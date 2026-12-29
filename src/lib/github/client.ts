import type { EnvironmentInput } from "../config";
import { allowedInstallations, appJwt, IntegrationError, requireInstallation } from "./security";

export interface Repository { id: number; name: string; full_name: string; default_branch: string; archived: boolean; }
export interface Workflow { id: number; name: string; path: string; state: string; }
export interface Installation { id: number; account: { login: string }; suspended_at: string | null; }
export interface WorkflowRunDetails { id: number; workflow_id: number; head_sha: string; head_branch: string | null; status: string; conclusion: string | null; event: string; run_attempt: number; repository: { id: number }; head_repository: { id: number } | null; }
export interface AppDelivery { id: number; guid: string; event: string; installation_id: number | null; repository_id: number | null; status_code: number; delivered_at: string; }
export interface WorkflowArtifact { id: number; name: string; size_in_bytes: number; archive_download_url: string; expired: boolean; digest?: string | null; }

export class GitHubClient {
  constructor(private transport: typeof fetch = fetch, private env: EnvironmentInput = process.env) {}

  private async response(path: string, token: string, body?: object, method?: "PATCH"): Promise<Response> {
    const response = await this.transport(`https://api.github.com${path}`, {
      method: method ?? (body ? "POST" : "GET"),
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const status = [403, 404].includes(response.status) ? response.status : 502;
      const body = await response.json().catch(() => undefined) as { message?: string } | undefined;
      const message = body?.message === "Workflow does not have 'workflow_dispatch' trigger"
        ? "The selected workflow does not support manual dispatch; add workflow_dispatch to its on triggers"
        : response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0"
          ? "GitHub rate limit reached; retry later"
          : "GitHub request failed; check installation access and permissions";
      throw new IntegrationError(response.status === 422 ? 422 : status, message);
    }
    return response;
  }

  private async request<T>(path: string, token: string, body?: object): Promise<T> {
    return (await this.response(path, token, body)).json() as Promise<T>;
  }

  private async pages<T>(path: string, token: string, key?: string): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const result = await this.request<T[] | Record<string, T[]>>(`${path}?per_page=100&page=${page}`, token);
      const batch = key ? (result as Record<string, T[]>)[key] : result as T[];
      items.push(...batch);
      if (batch.length < 100) return items;
    }
    throw new IntegrationError(502, "GitHub result exceeds supported size; narrow the installation scope");
  }

  async recentAppDeliveries(): Promise<AppDelivery[]> {
    const allowed = allowedInstallations(this.env);
    const rows = await this.request<AppDelivery[]>("/app/hook/deliveries?per_page=100", appJwt(this.env));
    return rows.filter(row => row.installation_id !== null && allowed.includes(row.installation_id));
  }

  async redeliverAppDelivery(deliveryId: number) {
    if (!Number.isSafeInteger(deliveryId) || deliveryId <= 0) throw new Error("Invalid delivery ID");
    await this.response(`/app/hook/deliveries/${deliveryId}/attempts`, appJwt(this.env), {});
  }

  async installations(): Promise<Installation[]> {
    const allowed = allowedInstallations(this.env);
    return (await this.pages<Installation>("/app/installations", appJwt(this.env)))
      .filter(item => allowed.includes(item.id) && !item.suspended_at)
      .map(({ id, account, suspended_at }) => ({ id, account: { login: account.login }, suspended_at }));
  }

  private async token(installationId: number) {
    requireInstallation(installationId, this.env);
    const result = await this.request<{ token: string }>(`/app/installations/${installationId}/access_tokens`, appJwt(this.env), {
      permissions: { contents: "read", actions: "write", metadata: "read" },
    });
    return result.token;
  }

  async repositories(installationId: number): Promise<Repository[]> {
    const token = await this.token(installationId);
    return (await this.pages<Repository>("/installation/repositories", token, "repositories"))
      .map(({ id, name, full_name, default_branch, archived }) => ({ id, name, full_name, default_branch, archived }));
  }

  async repositoryContext(installationId: number, repositoryId: number) {
    const token = await this.token(installationId);
    const repositories = await this.pages<Repository>("/installation/repositories", token, "repositories");
    const repository = repositories.find(item => item.id === repositoryId);
    if (!repository) throw new IntegrationError(403, "Repository is not authorized for this installation");
    if (repository.archived) throw new IntegrationError(409, "Archived repositories cannot be configured");
    const root = `/repos/${repository.full_name.split("/").map(encodeURIComponent).join("/")}`;
    return { repository, token, root };
  }

  async options(installationId: number, repositoryId: number) {
    const { repository, token, root } = await this.repositoryContext(installationId, repositoryId);
    const [branches, tags, workflows] = await Promise.all([
      this.pages<{ name: string }>(`${root}/branches`, token),
      this.pages<{ name: string }>(`${root}/tags`, token),
      this.pages<Workflow>(`${root}/actions/workflows`, token, "workflows"),
    ]);
    return { defaultRef: `heads/${repository.default_branch}`, refs: [...branches.map(b => `heads/${b.name}`), ...tags.map(t => `tags/${t.name}`)],
      workflows: workflows.filter(w => w.state === "active").map(({ id, name, path, state }) => ({ id, name, path, state })) };
  }

  async validate(installationId: number, repositoryId: number, ref: string, workflowId: number) {
    const { repository, token, root } = await this.repositoryContext(installationId, repositoryId);
    if (!/^(heads|tags)\/.+/.test(ref)) throw new IntegrationError(400, "Choose a branch or tag ref");
    const [gitRef, workflow] = await Promise.all([
      this.request<{ object: { sha: string } }>(`${root}/git/ref/${ref.split("/").map(encodeURIComponent).join("/")}`, token),
      this.request<Workflow>(`${root}/actions/workflows/${workflowId}`, token),
    ]);
    if (workflow.state !== "active" || !workflow.path.startsWith(".github/workflows/")) throw new IntegrationError(400, "Choose an active workflow");
    const file = await this.request<{ type: string }>(`${root}/contents/${workflow.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(`refs/${ref}`)}`, token);
    if (file.type !== "file") throw new IntegrationError(400, "Workflow does not exist on the selected ref");
    return { repository, workflow, refSha: gitRef.object.sha };
  }

  async dispatch(installationId: number, repositoryId: number, workflowId: number, ref: string) {
    const { token, root } = await this.repositoryContext(installationId, repositoryId);
    const refName = ref.replace(/^(heads|tags)\//, "");
    await this.response(`${root}/actions/workflows/${workflowId}/dispatches`, token, { ref: refName });
  }

  /** Cloud dispatch requires an explicit run identifier. A timeout or legacy 204 is ambiguous. */
  async dispatchWithRunId(installationId: number, repositoryId: number, workflowId: number, ref: string): Promise<number> {
    const { token, root } = await this.repositoryContext(installationId, repositoryId);
    const response = await this.response(`${root}/actions/workflows/${workflowId}/dispatches`, token, {
      ref: ref.replace(/^(heads|tags)\//, ""), return_run_details: true,
    });
    if (response.status !== 200) throw new IntegrationError(502, "Workflow dispatch acknowledgment is ambiguous");
    const result = await response.json() as { workflow_run_id?: number };
    if (!Number.isSafeInteger(result.workflow_run_id) || Number(result.workflow_run_id) <= 0) throw new IntegrationError(502, "Workflow dispatch acknowledgment has no valid run ID");
    return Number(result.workflow_run_id);
  }

  async workflowRun(installationId: number, repositoryId: number, runId: number): Promise<WorkflowRunDetails> {
    const { token, root } = await this.repositoryContext(installationId, repositoryId);
    return this.request<WorkflowRunDetails>(`${root}/actions/runs/${runId}`, token);
  }

  async openPullRequests(installationId: number, repositoryId: number) {
    const { root } = await this.repositoryContext(installationId, repositoryId);
    const credentials = await this.request<{ token: string }>(`/app/installations/${installationId}/access_tokens`, appJwt(this.env), {
      repository_ids: [repositoryId], permissions: { pull_requests: "read" },
    });
    return this.pages<{ number: number; head: { sha: string; repo: { id: number } | null }; base: { ref: string } }>(`${root}/pulls`, credentials.token);
  }

  async publishMergeGate(installationId: number, repositoryId: number, body: object, checkRunId?: number) {
    // Request Checks permission only for merge gating; existing integrations keep their original token scope.
    const { root } = await this.repositoryContext(installationId, repositoryId);
    const credentials = await this.request<{ token: string }>(`/app/installations/${installationId}/access_tokens`, appJwt(this.env), {
      repository_ids: [repositoryId], permissions: { checks: "write" },
    });
    const path = `${root}/check-runs${checkRunId ? `/${checkRunId}` : ""}`;
    return (await this.response(path, credentials.token, body, checkRunId ? "PATCH" : undefined)).json() as Promise<{ id: number; html_url: string }>;
  }

  async workflowArtifacts(installationId: number, repositoryId: number, runId: number): Promise<WorkflowArtifact[]> {
    const { token, root } = await this.repositoryContext(installationId, repositoryId);
    return (await this.pages<WorkflowArtifact>(`${root}/actions/runs/${runId}/artifacts`, token, "artifacts"))
      .filter(artifact => !artifact.expired);
  }
}
