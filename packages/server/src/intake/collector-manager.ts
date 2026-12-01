import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { IntakeSource } from "@agy-taskboard/shared";
import { Store, now } from "../db/client.js";
import { Events } from "../events.js";
const Item = z.object({
  source_ref: z.string().min(1),
  title: z.string().min(1),
  description: z.string().default(""),
});
export class CollectorManager {
  private timer?: NodeJS.Timeout;
  private active = new Map<string, Promise<any>>();
  private controller = new AbortController();
  constructor(
    private store: Store,
    private events: Events,
  ) {}
  start() {
    this.timer = setInterval(() => {
      for (const source of this.store
        .list<IntakeSource>("intake_sources")
        .filter((s) => s.enabled && s.type !== "webhook")) {
        if (
          !source.last_run_at ||
          Date.now() - Date.parse(source.last_run_at) >=
            (source.config_json.interval_sec ?? 60) * 1000
        )
          this.trigger(source.id).catch(() => {});
      }
    }, 1000);
    this.timer.unref();
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.controller.abort();
    await Promise.allSettled(this.active.values());
  }
  ingest(source: IntakeSource, input: unknown) {
    if (!source.enabled)
      throw Object.assign(new Error("Intake disabled"), { status: 409 });
    const item = Item.parse(input);
    const prior = this.store.list("tasks", {
      project_id: source.project_id,
      source_ref: item.source_ref,
    })[0];
    const task =
      prior ??
      this.store.createTask({
        project_id: source.project_id,
        title: item.title,
        description: item.description,
        status: "backlog",
        executor: source.default_executor,
        source_ref: item.source_ref,
        source_type:
          source.type === "github_issues"
            ? "github_issue"
            : source.type === "local_markdown_dir"
              ? "local_inbox"
              : "webhook",
      });
    this.store.create("intake_logs", {
      source_id: source.id,
      source_ref: item.source_ref,
      task_id: task.id,
      status: prior ? "duplicate" : "ingested",
      error_message: null,
      created_at: now(),
    });
    if (!prior)
      this.events.publish("intake.ingested", { source_id: source.id, task });
    return { task, duplicate: Boolean(prior) };
  }
  trigger(id: string): Promise<any> {
    const existing = this.active.get(id);
    if (existing) return existing;
    const job = this.collect(id).finally(() => this.active.delete(id));
    this.active.set(id, job);
    return job;
  }
  private async collect(id: string) {
    const source = this.store.get<IntakeSource>("intake_sources", id);
    if (!source.enabled)
      throw Object.assign(new Error("Intake disabled"), { status: 409 });
    try {
      const results = [];
      if (source.type === "webhook") return { results: [] };
      if (source.type === "local_markdown_dir") {
        const directory = await realpath(source.config_json.directory!);
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
          const path = join(directory, entry.name),
            content = await readFile(path, "utf8");
          results.push(
            this.ingest(source, {
              source_ref: path,
              title: content.match(/^#\s+(.+)$/m)?.[1] ?? entry.name,
              description: content,
            }),
          );
        }
      }
      if (source.type === "github_issues") {
        let page = 1;
        while (true) {
          const url = `https://api.github.com/repos/${source.config_json.repo}/issues?state=open&per_page=100&page=${page}`;
          const response = await fetch(url, {
            headers: {
              Accept: "application/vnd.github+json",
              ...(source.config_json.token
                ? { Authorization: `Bearer ${source.config_json.token}` }
                : {}),
            },
            signal: AbortSignal.any([
              this.controller.signal,
              AbortSignal.timeout(15000),
            ]),
          });
          if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
          const issues: any = await response.json();
          if (!Array.isArray(issues))
            throw new Error("Invalid GitHub issues response");
          for (const issue of issues.filter((v: any) => !v.pull_request))
            results.push(
              this.ingest(source, {
                source_ref: issue.html_url,
                title: issue.title,
                description: issue.body ?? "",
              }),
            );
          if (issues.length < 100) break;
          if (++page > 100)
            throw new Error("GitHub pagination exceeded 100 pages");
        }
      }
      return { results };
    } catch (error) {
      this.store.create("intake_logs", {
        source_id: id,
        source_ref: null,
        task_id: null,
        status: "failed",
        error_message: String(error),
        created_at: now(),
      });
      throw error;
    } finally {
      this.store.update("intake_sources", id, {
        last_run_at: now(),
        updated_at: now(),
      });
    }
  }
}
