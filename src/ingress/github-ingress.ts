import type { Config } from '../config.js';
import { criteriaSchema } from '../domain.js';
import type { GitHubPort } from '../ports.js';
import type { ControlPlaneStore } from '../storage/index.js';
import type { ProjectCommandService } from '../control/project-commands.js';

export class GitHubIngress {
  private collecting: Promise<void> | null = null;

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly github: GitHubPort,
    private readonly projects: ProjectCommandService,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  async collect(): Promise<void> {
    if (this.collecting) return this.collecting;
    const work = this.collectSources();
    this.collecting = work;
    try { await work; } finally { this.collecting = null; }
  }

  private async collectSources(): Promise<void> {
    await this.projects.ensure();
    const observed = new Set<string>();
    const projectCriteria = criteriaSchema.parse({ states: ['open', 'closed'], taskTypes: null });
    for (const project of this.config.projects) {
      for (const repository of project.repositories) {
        try {
          for await (const source of this.github.list({ name: repository.name, criteria: projectCriteria })) {
            observed.add(source.id);
            await this.projects.recordGitHubIssue(source, project);
          }
        } catch (error) {
          this.reportProblem(`github:${repository.name}`, error);
        }
      }
    }
    await this.refreshTrackedIssues(observed);
  }

  private async refreshTrackedIssues(observed: Set<string>): Promise<void> {
    for (const config of this.config.projects) {
      const state = this.store.projects.routing(config.id);
      if (!state) continue;
      for (const issue of state.issues) {
        try {
          if (!observed.has(issue.id)) {
            await this.projects.recordGitHubIssue(await this.github.get(issue.repository, issue.number), config);
          }
          for await (const comment of this.github.comments(issue.repository, issue.number)) {
            this.projects.recordGitHubComment(config.id, comment);
          }
        } catch (error) {
          this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  async close(): Promise<void> {
    await this.collecting;
  }
}
