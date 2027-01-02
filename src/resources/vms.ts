import { CoveConnectionError, CoveError, CoveTimeoutError } from "../errors.js";
import { apiPath, isAbortLike, type CoveHttp, type RequestOverrides } from "../http.js";
import { EXEC_ENCODING_QUERY, execChunkDecoder, parseSSE } from "../sse.js";
import { VmFilesResource } from "./files.js";
import type {
  AddPortRequest,
  AttentionStatus,
  CloneRequest,
  CloneResponse,
  ConnectionInfo,
  CreateInviteRequest,
  CreateVmRequest,
  CreateVmResponse,
  ExecCollectResult,
  ExecEvent,
  ExecOutputDto,
  ExecRequestDto,
  ExecWithSecretsRequest,
  GetVmConsoleParams,
  GrantShareOutcome,
  GrantShareRequest,
  InjectSelector,
  ListVmEventsParams,
  ListVmProcessesParams,
  ListVmsParams,
  OfferVmOwnerRequest,
  OwnerAcceptDto,
  OwnerOfferDetailDto,
  OwnerOfferDto,
  ProxyInvite,
  ProxyPortInfo,
  ProxyUrlInfo,
  RaiseAttentionRequest,
  RaiseOutcome,
  RemovalResponse,
  RenameVmRequest,
  ResizeRequest,
  ResizeResult,
  RevokeShareOutcome,
  SetPortPublicResponse,
  SetPublicRequest,
  ShareEntry,
  SharedVmSummary,
  StopVmAnswer,
  StreamVmConsoleParams,
  TelemetryParams,
  VmConsole,
  VmDetail,
  VmEvent,
  VmEventsPage,
  VmProcess,
  VmState,
  VmStats,
  VmSummary,
  VmSummaryPage,
  VmTelemetrySeries,
  WakeRequest,
} from "../types.js";

export interface ExecOptions {
  command: string[];
  /**
   * Deadline the *server* enforces on the command inside the guest. Distinct
   * from `RequestOverrides.timeoutMs`, which is this client's own deadline on
   * the HTTP request carrying it.
   */
  timeoutSecs?: number;
  /**
   * Working directory. A relative path resolves against the home directory of
   * the account the command runs as; default that home directory (`/root`).
   */
  cwd?: string;
  /**
   * Extra environment variables, set last so they win over the guest's
   * login-like defaults (`PATH` included). At most 128; names at most 256
   * bytes with no `=`; no NUL in names or values.
   */
  env?: Record<string, string>;
  /** Account to run as, by name in the VM's `/etc/passwd`. Default: root. */
  user?: string;
  /**
   * Run through the account's login shell (`<shell> -l -c`) so its profile
   * files apply. Default `false`.
   */
  login?: boolean;
  /**
   * Written to the command's stdin, which is then closed. A string is sent as
   * UTF-8 text (`stdin`), bytes byte for byte (`stdin_b64`). At most
   * 1 MiB; the server refuses more before anything runs. A guest agent older
   * than protocol 10 refuses it (the stream's `error` event) rather than run
   * the command without it. The SDK first reads the server's API version (a
   * `GET /api/whoami`) and throws a `CoveError`, sending nothing, below
   * {@link EXEC_STDIN_MIN_API_VERSION}: an older server would drop stdin.
   */
  stdin?: string | Uint8Array | ArrayBuffer | null;
}

/**
 * First server API version that takes exec stdin (`stdin`, `stdin_b64`). An
 * older server ignores both fields and would run the command on empty input,
 * so an exec with stdin first reads the server's version and refuses below
 * this. Equal to the server's `EXEC_STDIN_API_VERSION`;
 * `cove/cove-cli/tests/version_drift.rs` checks the two stay equal.
 */
export const EXEC_STDIN_MIN_API_VERSION: number = 8;

/**
 * The request fields for `stdin`: a string as text, any byte view or
 * `ArrayBuffer` (from any realm) as base64, `undefined` or `null` as unset
 * (as on every other optional field). Anything else throws, so a command
 * never runs without the input it was given.
 */
function stdinFields(stdin: unknown): { stdin?: string; stdin_b64?: string } {
  if (stdin === undefined || stdin === null) return {};
  if (typeof stdin === "string") return { stdin };
  if (ArrayBuffer.isView(stdin)) {
    return { stdin_b64: bytesToBase64(new Uint8Array(stdin.buffer, stdin.byteOffset, stdin.byteLength)) };
  }
  if (Object.prototype.toString.call(stdin) === "[object ArrayBuffer]") {
    return { stdin_b64: bytesToBase64(new Uint8Array(stdin as ArrayBuffer)) };
  }
  throw new TypeError("exec stdin must be a string, a Uint8Array (or other byte view) or an ArrayBuffer");
}

/** Standard base64 (with padding) of `bytes`, without Node's `Buffer`. */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  // In slices, so a 1 MiB input does not overflow the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export interface ExecWithSecretsOptions {
  command: string[];
  selector: InjectSelector;
  /**
   * Seconds the command may run in the guest; the server's default is 30 and
   * it refuses more than 3600 with 400 `validation_failed`. Past it the guest
   * kills the command and everything that stayed in its process group, and the
   * result is `exit_code` 124 with `timed_out: true`.
   */
  timeoutSecs?: number;
}

/**
 * Parse the JSON payload of a terminal exec event. A truncated stream would
 * otherwise surface a bare `SyntaxError` from `JSON.parse`, breaking the SDK's
 * contract that everything it throws is a `CoveError`.
 */
function parseTerminalEvent<T>(kind: string, data: string): T {
  try {
    return JSON.parse(data) as T;
  } catch {
    const shown = data.length > 200 ? `${data.slice(0, 200)}…` : data;
    throw new CoveError(`Malformed \`${kind}\` event in exec stream: ${shown}`);
  }
}

/** Resolve after `ms`, or reject with `signal.reason` on abort; the timer never outlives either. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** `client.vms` — VM lifecycle, monitoring, and exec. */
export class VmsResource {
  /** Single-file transfer in and out of a running VM. See {@link VmFilesResource}. */
  readonly files: VmFilesResource;

  constructor(private readonly http: CoveHttp) {
    this.files = new VmFilesResource(http);
  }

  /**
   * List VMs visible to the caller (cursor-paginated). Scope: `vms:read`.
   * Returns one page ordered by `name`; use {@link iter} to walk them all.
   */
  list(params: ListVmsParams = {}, overrides: RequestOverrides = {}): Promise<VmSummaryPage> {
    return this.http.request<VmSummaryPage>("GET", apiPath`/api/vms`, {
      ...overrides,
      query: { state: params.state, limit: params.limit, cursor: params.cursor, tag: params.tag },
    });
  }

  /**
   * Iterate every VM visible to the caller, transparently following
   * `next_cursor` across pages. Scope: `vms:read`.
   *
   * Use this, not `list()`, when you mean "all my VMs" — `list()` answers with
   * one page and a cursor, and treating that page as the whole set is the
   * mistake the page envelope exists to prevent.
   */
  async *iter(
    params: ListVmsParams = {},
    overrides: RequestOverrides = {},
  ): AsyncGenerator<VmSummary> {
    let cursor = params.cursor;
    for (;;) {
      const page = await this.list({ ...params, cursor }, overrides);
      for (const vm of page.vms) yield vm;
      if (!page.next_cursor) return;
      cursor = page.next_cursor;
    }
  }

  /**
   * Create a VM. Scope: `vms:write`.
   * Returns 202 immediately; creation continues in the background — poll
   * `get(name)` for state. Pre-flight failures (name taken, quota/admission
   * denial, validation) return synchronously as 400/409/422; 503 if the
   * host cannot admit the request.
   */
  create(req: CreateVmRequest, overrides: RequestOverrides = {}): Promise<CreateVmResponse> {
    return this.http.request<CreateVmResponse>("POST", apiPath`/api/vms`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * Get VM detail. Scope: `vms:read`.
   * During the cold-create window the server synthesizes a partial DTO with
   * `state: "creating"`, empty `mac_address`, and zeroed sizes. 404-over-403:
   * a VM that exists but isn't yours reads the same as a missing one.
   * For 5 minutes after your own create of `name` was accepted and then
   * failed, the failure's own error is thrown in place of the 404:
   * `ConflictError` for a refusal by admission or a quota, `ServerError` for
   * a host with no room (503) or a create that failed (500). The server marks
   * that answer with the header `x-cove-create-failed: 1`.
   */
  get(name: string, overrides: RequestOverrides = {}): Promise<VmDetail> {
    return this.http.request<VmDetail>("GET", apiPath`/api/vms/${name}`, overrides);
  }

  /**
   * Poll `get(name)` until the VM's state is one of `states`. Throws `CoveTimeoutError` (no `cause`) after
   * `timeoutMs` (default 300 000) naming the last state seen; `signal` aborts it (the abort error passes through).
   * `opts.signal` takes precedence over `overrides.signal` (Node 18 has no `AbortSignal.any`, so the two are not combined).
   * Scope: `vms:read`.
   */
  async waitForState(
    name: string,
    states: readonly VmState[],
    opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
    overrides: RequestOverrides = {},
  ): Promise<VmDetail> {
    const timeoutMs = opts.timeoutMs ?? 300_000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      opts.signal?.throwIfAborted();
      const vm = await this.get(name, { ...overrides, signal: opts.signal ?? overrides.signal });
      if (states.includes(vm.state)) return vm;
      if (Date.now() >= deadline) throw new CoveTimeoutError(`VM ${name} still ${vm.state} after ${timeoutMs} ms`);
      await sleep(Math.min(opts.intervalMs ?? 1000, Math.max(0, deadline - Date.now())), opts.signal);
    }
  }

  /**
   * Delete a VM. Scope: `vms:write`.
   * 202 if deletion is accepted and runs in the background; 204 if a
   * defunct/failed row squatting the name was purged synchronously, or if an
   * admin's delete drained an unclaimed warm-pool standby (`pool-…`) by name.
   */
  delete(name: string, overrides: RequestOverrides = {}): Promise<void> {
    return this.http.request<void>("DELETE", apiPath`/api/vms/${name}`, overrides);
  }

  /**
   * Stop a VM (async graceful shutdown). Scope: `vms:write`. 202 accepted, 409 on invalid state,
   * 403 when the VM is ephemeral and the caller may not delete it.
   *
   * Resolves to the server's answer: `schedules_deletion` is true when this stop deletes the VM,
   * with a sentence in `message`. A server that predates the answer replies with an empty 202,
   * read as `{ schedules_deletion: false }`.
   *
   * `stop_timeout_secs` is the time the guest gets to shut down. When it runs out, Cove cuts the
   * VM's power, and the stopped VM's detail (`get`) says so in `stopped_because`.
   */
  async stop(name: string, overrides: RequestOverrides = {}): Promise<StopVmAnswer> {
    const answer = await this.http.request<StopVmAnswer | undefined>(
      "POST",
      apiPath`/api/vms/${name}/stop`,
      overrides,
    );
    return answer ?? { schedules_deletion: false };
  }

  /** Start a stopped VM. Scope: `vms:write`. 409 on invalid state or admission denial. */
  start(name: string, overrides: RequestOverrides = {}): Promise<void> {
    return this.http.request<void>("POST", apiPath`/api/vms/${name}/start`, overrides);
  }

  /** Pause a running VM. Scope: `vms:write`. 409 on invalid state. */
  pause(name: string, overrides: RequestOverrides = {}): Promise<void> {
    return this.http.request<void>("POST", apiPath`/api/vms/${name}/pause`, overrides);
  }

  /** Resume a paused VM. Scope: `vms:write`. 409 on invalid state or admission denial. */
  resume(name: string, overrides: RequestOverrides = {}): Promise<void> {
    return this.http.request<void>("POST", apiPath`/api/vms/${name}/resume`, overrides);
  }

  /**
   * Return a `failed` VM to `stopped`, so `start` can boot it from its disk.
   * Scope: `vms:write`. 409 when the VM is not failed, its hypervisor process
   * may still run, or its disk is missing (delete it instead).
   */
  recover(name: string, overrides: RequestOverrides = {}): Promise<void> {
    return this.http.request<void>("POST", apiPath`/api/vms/${name}/recover`, overrides);
  }

  /**
   * Wake a VM from a checkpoint. Scope: `vms:write`. A `hibernated` VM
   * wakes from a checkpoint with memory; a `stopped` VM wakes from a
   * disk-only one, whose disk replaces the VM's. Omit `checkpoint_id` to
   * wake from the latest available checkpoint, except on a `stopped` VM
   * whose latest is disk-only or a `hibernated` VM whose disk was written
   * after it was hibernated: that is refused with 409
   * `disk_rollback_not_named` and changes nothing (call `start` to boot the
   * current disk, or pass the checkpoint's id to roll back). 409
   * `invalid_state_transition` on any other state the checkpoint cannot wake.
   *
   * Waking a `stopped` VM with a disk-only checkpoint's id is the in-place
   * disk rollback: there is no separate rollback call. Waking discards the
   * VM's current disk and every write since the checkpoint is lost, so
   * checkpoint first to keep it. Naming an older checkpoint on a `hibernated`
   * VM rolls back its disk and memory too. There is no
   * `client.checkpoints.restore()`: `restore` is reserved for a future
   * dedicated operation.
   */
  wake(
    name: string,
    req: WakeRequest = {},
    overrides: RequestOverrides = {},
  ): Promise<void> {
    return this.http.request<void>("POST", apiPath`/api/vms/${name}/wake`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * Resize CPU/memory (running or stopped) or grow disk (stopped). Scope: `vms:write`.
   * `restart: true` lets it reboot the VM to go below the vCPUs it booted
   * with; without it a resize never reboots. `force: true` shrinks memory even
   * below what the guest is using, which is otherwise refused (422, naming the
   * smallest size allowed), as is a shrink whose guest memory cannot be read.
   * `partial: true` (with `reason`) means the VM did not reach the size asked
   * for: a memory shrink the guest could not give back, or, with `restart`, a
   * grow after the restart's start that failed (`restart: "restarted"`; off a
   * Mac, send the resize again without `restart` to retry the grow). A Mac
   * starts the VM at its new vCPU count and memory (its boot size), so nothing
   * grows after the start there, and a resize without `restart` cannot make up a
   * size the VM came up without. On a Mac a running VM's `cpus` or `memory_mb`
   * change only with `restart`; a memory grow that would leave the Mac short of
   * free memory is refused before the stop, and a warning is in `warnings`.
   * `disk_size_gb` is mutually exclusive with `cpus`/`memory_mb` (422).
   * `memory_mb` must be a multiple of 2. Disk grow requires a stopped VM.
   */
  resize(
    name: string,
    req: ResizeRequest,
    overrides: RequestOverrides = {},
  ): Promise<ResizeResult> {
    return this.http.request<ResizeResult>("POST", apiPath`/api/vms/${name}/resize`, {
      ...overrides,
      body: req,
    });
  }

  /** Clone a VM. Scope: `vms:write`. */
  clone(
    source: string,
    req: CloneRequest,
    overrides: RequestOverrides = {},
  ): Promise<CloneResponse> {
    return this.http.request<CloneResponse>("POST", apiPath`/api/vms/${source}/clone`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * Rename a VM to `req.new_name`. Scope: `vms:write`; the caller needs the
   * permission to delete the VM (404 otherwise, the same as a missing VM).
   * The VM keeps its id, disk, state and everything attached to it, and a
   * running VM keeps running; its SSH and HTTP addresses, DNS name and
   * hostname move to the new name, and the old name goes into the same
   * cooldown a deleted VM's name does. Resolves to the VM's detail under its
   * new name. When the new name no longer leads the caller to the VM by the
   * time the rename is done, the body is partial: `vm_id`, `name` and `state`
   * (and the degraded flags) are set, and every other field is an empty
   * string, zero or its default.
   *
   * 400 `invalid_vm_name` when the new name breaks the name rule, is the VM's
   * own name or is held by a bastion target. A 409 `ConflictError` is either a
   * taken name (`vm_name_taken`; `err.createConflict()` gives
   * `{kind:"name_taken", retryAfterSecs}`, `retryAfterSecs` set while the
   * name is in its cooldown) or `invalid_state_transition` (the VM is being
   * created or deleted, or another operation or an earlier rename is still
   * running on it: retry shortly). A 502 with code `unavailable` means the access
   * proxy refused and the rename was undone, so the VM keeps its name; a 502
   * or 504 with `internal_error` is a remote core's answer that was unreadable
   * or never came whole, so the rename may have happened. A 503 means it failed
   * and was undone, or is being undone in the background. After a 502 with
   * `internal_error`, a 504 or a 503, read the VM's name before retrying.
   */
  rename(
    name: string,
    req: RenameVmRequest,
    overrides: RequestOverrides = {},
  ): Promise<VmDetail> {
    return this.http.request<VmDetail>("POST", apiPath`/api/vms/${name}/rename`, {
      ...overrides,
      body: req,
    });
  }

  /** Mint an SSH connection ticket. Scope: `vms:exec`, as the ticket opens a shell. */
  connect(name: string, overrides: RequestOverrides = {}): Promise<ConnectionInfo> {
    return this.http.request<ConnectionInfo>(
      "POST",
      apiPath`/api/vms/${name}/connect`,
      overrides,
    );
  }

  /** Proxy URLs (SSH + per-port HTTPS) for a VM. Scope: `vms:read`. */
  getUrl(name: string, overrides: RequestOverrides = {}): Promise<ProxyUrlInfo> {
    return this.http.request<ProxyUrlInfo>("GET", apiPath`/api/vms/${name}/url`, overrides);
  }

  /**
   * Expose a guest port through the HTTPS proxy. Scope: `ports:write`. 201
   * created, 200 when the port was already published (idempotent: a retry, or
   * the primary port, comes back unchanged), 422 on validation failure.
   * Resolves to the port and its URL; `undefined` from a server older than API
   * version 7, which answers without a body.
   */
  addPort(
    name: string,
    req: AddPortRequest,
    overrides: RequestOverrides = {},
  ): Promise<ProxyPortInfo | undefined> {
    return this.http.request<ProxyPortInfo | undefined>(
      "POST",
      apiPath`/api/vms/${name}/ports`,
      {
        ...overrides,
        body: req,
      },
    );
  }

  /**
   * Remove an exposed port. Scope: `ports:write`. Idempotent: `existed` is
   * `false` when the port was not published; `undefined` from a server older
   * than API version 7, which does not say.
   */
  removePort(
    name: string,
    port: number,
    overrides: RequestOverrides = {},
  ): Promise<RemovalResponse | undefined> {
    return this.http.request<RemovalResponse | undefined>(
      "DELETE",
      apiPath`/api/vms/${name}/ports/${port}`,
      overrides,
    );
  }

  /**
   * Toggle public (unauthenticated) access on the primary port. Scope: `ports:write`.
   * The change is made once this resolves. `warnings` in the answer says what else
   * to know, such as a port made private that may still be open at the gateway.
   * `undefined` does not mean "no warnings": it comes from an older server, which
   * answers without a body and cannot say whether the gateway has followed.
   */
  setPortPublic(
    name: string,
    port: number,
    req: SetPublicRequest,
    overrides: RequestOverrides = {},
  ): Promise<SetPortPublicResponse | undefined> {
    return this.http.request<SetPortPublicResponse | undefined>(
      "PUT",
      apiPath`/api/vms/${name}/ports/${port}/public`,
      {
        ...overrides,
        body: req,
      },
    );
  }

  /** List every registered port and its exposure state. Scope: `ports:read`. */
  listPorts(name: string, overrides: RequestOverrides = {}): Promise<ProxyPortInfo[]> {
    return this.http.request<ProxyPortInfo[]>("GET", apiPath`/api/vms/${name}/ports`, overrides);
  }

  /** Mint a time-limited share invite for a port. Scope: `ports:write`. */
  createInvite(
    name: string,
    port: number,
    req: CreateInviteRequest,
    overrides: RequestOverrides = {},
  ): Promise<ProxyInvite> {
    return this.http.request<ProxyInvite>(
      "POST",
      apiPath`/api/vms/${name}/ports/${port}/invites`,
      { ...overrides, body: req },
    );
  }

  /** List active invite links for this VM's proxy ports. Scope: `ports:read`. */
  listInvites(name: string, overrides: RequestOverrides = {}): Promise<ProxyInvite[]> {
    return this.http.request<ProxyInvite[]>(
      "GET",
      apiPath`/api/vms/${name}/invites`,
      overrides,
    );
  }

  /** Revoke an invite link. Scope: `ports:write`. */
  revokeInvite(
    name: string,
    inviteId: string,
    overrides: RequestOverrides = {},
  ): Promise<void> {
    return this.http.request<void>(
      "DELETE",
      apiPath`/api/vms/${name}/invites/${inviteId}`,
      overrides,
    );
  }

  // -------------------------------------------------------------------------
  // Attention: a VM's "needs a person" signal.
  // -------------------------------------------------------------------------

  /**
   * Say a VM needs a person, with a one-line `reason`. Scope: `attention:write`.
   * People who can see the VM see a "Needs you" badge on it in the web app, and
   * the reason on its page as plain text, labelled with this key; Cove sends no
   * notification. The caller also needs the VM's SSH right; without it the
   * answer is the unknown-VM 404.
   *
   * One signal per VM: a raise with a different reason replaces it, and a raise
   * of the reason already shown moves its expiry (`refreshed` is `true`). It
   * lasts 12 hours from the last raise and ends sooner when it is cleared, the
   * VM stops, hibernates or is deleted, or this key is revoked. A raise on the
   * same VM within 10 seconds of the last one, or the 61st by one key within an
   * hour, is a 429 `RateLimitError`. 422 (nothing stored) when the reason is
   * empty after trimming, longer than 200 characters or 800 bytes, or holds a
   * control character (a newline, tab or ESC included) or a Unicode format
   * character (a bidi override, a zero-width character).
   */
  raiseAttention(
    name: string,
    req: RaiseAttentionRequest,
    overrides: RequestOverrides = {},
  ): Promise<RaiseOutcome> {
    return this.http.request<RaiseOutcome>("PUT", apiPath`/api/vms/${name}/attention`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * Whether a VM has a "needs a person" signal up, and since when
   * (`needs_a_person` and, when true, `raised_at`). Scope: `vms:read`. The
   * reason is not part of the answer: no API key can read it, it is shown to
   * people in the web app.
   */
  getAttention(name: string, overrides: RequestOverrides = {}): Promise<AttentionStatus> {
    return this.http.request<AttentionStatus>(
      "GET",
      apiPath`/api/vms/${name}/attention`,
      overrides,
    );
  }

  /**
   * Clear a VM's "needs a person" signal. Scope: `attention:write`. Idempotent:
   * `existed` is `true` when there was a signal and `false` when there was not.
   * The caller also needs the VM's SSH right; without it the answer is the
   * unknown-VM 404.
   */
  clearAttention(name: string, overrides: RequestOverrides = {}): Promise<RemovalResponse> {
    return this.http.request<RemovalResponse>(
      "DELETE",
      apiPath`/api/vms/${name}/attention`,
      overrides,
    );
  }

  // -------------------------------------------------------------------------
  // Sharing. Every method here is served on the external API listener of
  // every host.
  // -------------------------------------------------------------------------

  /**
   * VMs someone else shared with the caller, never the caller's own. Lighter
   * than {@link VmsResource.list} (no tags, no share count) but carries
   * `owner`. Scope: `vms:read`.
   */
  listShared(overrides: RequestOverrides = {}): Promise<SharedVmSummary[]> {
    return this.http.request<SharedVmSummary[]>(
      "GET",
      apiPath`/api/vms/shared-with-me`,
      overrides,
    );
  }

  /**
   * Who has access to a VM. Scope: `access:read`; the VM's owner and
   * administrators only. 404 means absent or not yours (a sharee gets the
   * same 404).
   */
  listAccess(name: string, overrides: RequestOverrides = {}): Promise<ShareEntry[]> {
    return this.http.request<ShareEntry[]>(
      "GET",
      apiPath`/api/vms/${name}/access`,
      overrides,
    );
  }

  /**
   * Grant a user or team access to a VM (201). A user must have signed in to
   * the server at least once: one it has never seen is refused with 422
   * `user_never_signed_in` and nothing is granted. `user_known: false` means
   * the user has no account at the access gateway right now: the grant still
   * stands and applies when they next sign in. Scope: `access:write`; the
   * VM's owner and administrators only. 400 malformed grant; 404 means absent
   * or not yours.
   */
  grantAccess(
    name: string,
    req: GrantShareRequest,
    overrides: RequestOverrides = {},
  ): Promise<GrantShareOutcome> {
    return this.http.request<GrantShareOutcome>("POST", apiPath`/api/vms/${name}/access`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * Revoke a share. `subjectType` is `"user"` or `"team"`; `subjectId` the
   * username or team name. The outcome lists any edges or sessions the server
   * could not confirm torn down (it retries them). Scope: `access:write`; the
   * VM's owner and administrators only. 400 unknown subject type; 404 means
   * absent or not yours.
   */
  revokeAccess(
    name: string,
    subjectType: string,
    subjectId: string,
    overrides: RequestOverrides = {},
  ): Promise<RevokeShareOutcome> {
    return this.http.request<RevokeShareOutcome>(
      "DELETE",
      apiPath`/api/vms/${name}/access/${subjectType}/${subjectId}`,
      overrides,
    );
  }

  // -------------------------------------------------------------------------
  // Owner offer: handing a team VM to another member of its team.
  // -------------------------------------------------------------------------

  /**
   * Offer a VM that a person owns and that is attributed to a team to another
   * current member of that team (`recipient` is their username). Nothing
   * changes hands until the recipient calls {@link VmsResource.acceptOwnerOffer}.
   * Scope: `access:write`, as a person (a session or a personal API key that is
   * not a connected app); the VM's owner, a fleet administrator or an admin of
   * the VM's team. The offer lapses after seven days and when the situation it
   * rests on changes. The answer's `notice` says that anything already copied
   * out of the VM is not recalled by the transfer. 400 malformed body; 403 the
   * recipient is not a member of the team; 404 absent or not yours (a team or
   * service key, a connected app and an agent's restricted sign-in get the
   * same 404); 409 the VM already has a pending offer, is still being created,
   * or changed owner or team meanwhile; 422 the VM is owned by a team or a
   * service key, has no team, or the recipient already owns it or is a team or
   * service account.
   */
  offerOwner(
    name: string,
    req: OfferVmOwnerRequest,
    overrides: RequestOverrides = {},
  ): Promise<OwnerOfferDto> {
    return this.http.request<OwnerOfferDto>("PUT", apiPath`/api/vms/${name}/owner-offer`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * The pending offer of a VM, and `who_keeps_access`: everyone who can still
   * SSH into it or run commands in it once the recipient owns it: all of them
   * will be able to read the recipient's own secrets and those of all their
   * teams. `leaves_project` says whether the VM would leave a project; only
   * the recipient is told.
   * Scope: `access:read`; the offerer side and the recipient may read the offer.
   * 404 absent, not yours, or no pending offer.
   */
  getOwnerOffer(name: string, overrides: RequestOverrides = {}): Promise<OwnerOfferDetailDto> {
    return this.http.request<OwnerOfferDetailDto>(
      "GET",
      apiPath`/api/vms/${name}/owner-offer`,
      overrides,
    );
  }

  /**
   * End a VM's pending offer: the offerer side (the owner, a fleet
   * administrator, an admin of the team) withdraws it, the recipient declines
   * it. Nothing else changes. Scope: `access:write`. Resolves with no value
   * (204). 404 absent, not yours, or no pending offer.
   */
  withdrawOwnerOffer(name: string, overrides: RequestOverrides = {}): Promise<void> {
    return this.http.request<void>("DELETE", apiPath`/api/vms/${name}/owner-offer`, overrides);
  }

  /**
   * Accept a VM's pending offer, making the caller its owner. Only the
   * recipient accepts, as a person (their own session or personal API key,
   * not a connected app). Scope: `access:write`. The VM's secrets are
   * delivered again: the previous owner's leave the VM, then the caller's own
   * and those of all their teams arrive, readable by everyone who can get into
   * it; `secrets_redelivery` says how that went (`delivered`, `not_running`,
   * `failed` or `not_applicable`), `secrets_failure` whether the previous
   * owner's may still be in the VM (`previous_owner_may_remain`) or the
   * caller's aren't all delivered yet (`new_owner_incomplete`), and
   * `who_keeps_access` lists everyone who can still SSH or exec into the VM.
   * `left_project` says whether the VM left a project.
   * 404 absent, no pending offer or it lapsed, or the caller may not accept
   * it; 409 the owner, team or offer changed meanwhile: read it and retry.
   */
  acceptOwnerOffer(name: string, overrides: RequestOverrides = {}): Promise<OwnerAcceptDto> {
    return this.http.request<OwnerAcceptDto>(
      "POST",
      apiPath`/api/vms/${name}/owner-offer/accept`,
      overrides,
    );
  }

  /** Top guest processes ranked by usage. Scope: `vms:exec`. Guest process names are data-plane content, not VM metadata — gated the same as console access. */
  processes(
    name: string,
    params: ListVmProcessesParams = {},
    overrides: RequestOverrides = {},
  ): Promise<VmProcess[]> {
    return this.http.request<VmProcess[]>("GET", apiPath`/api/vms/${name}/processes`, {
      ...overrides,
      query: { top: params.top },
    });
  }

  /** Point-in-time guest stats. Scope: `vms:read`. */
  stats(name: string, overrides: RequestOverrides = {}): Promise<VmStats> {
    return this.http.request<VmStats>("GET", apiPath`/api/vms/${name}/stats`, overrides);
  }

  /** Tail of the serial console log. Scope: `vms:exec`. Console output is data-plane content, not VM metadata. */
  console(
    name: string,
    params: GetVmConsoleParams = {},
    overrides: RequestOverrides = {},
  ): Promise<VmConsole> {
    return this.http.request<VmConsole>("GET", apiPath`/api/vms/${name}/console`, {
      ...overrides,
      query: { lines: params.lines },
    });
  }

  /**
   * Live serial console stream (SSE). Scope: `vms:exec`. Same data-plane
   * reasoning as {@link console} — the historical snapshot and the
   * live tail are gated identically.
   * Emits `lines` historical lines first, then live-tails until the server ends
   * the stream; leave the loop or abort `overrides.signal` to stop.
   * When the server reports that following the console was cut off, the generator
   * yields the lines sent before that and then throws a {@link CoveConnectionError}
   * with the reason. A clean end just ends the generator.
   */
  async *streamConsole(
    name: string,
    params: StreamVmConsoleParams = {},
    overrides: RequestOverrides = {},
  ): AsyncGenerator<string> {
    const response = await this.http.requestSSE(
      "GET",
      apiPath`/api/vms/${name}/console/stream`,
      { ...overrides, query: { lines: params.lines } },
    );
    if (!response.body) return;
    for await (const evt of parseSSE(response.body)) {
      if (evt.event === "console") yield evt.data;
      else if (evt.event === "error") {
        throw new CoveConnectionError(`Console stream was cut off: ${evt.data}`);
      }
    }
  }

  /** Per-VM telemetry time series. Scope: `vms:read`. */
  telemetry(
    name: string,
    params: TelemetryParams = {},
    overrides: RequestOverrides = {},
  ): Promise<VmTelemetrySeries> {
    return this.http.request<VmTelemetrySeries>("GET", apiPath`/api/vms/${name}/telemetry`, {
      ...overrides,
      query: { from: params.from, to: params.to, step: params.step, limit: params.limit },
    });
  }

  /** Per-VM event log (cursor-paginated). Scope: `vms:read`. */
  eventsLog(
    name: string,
    params: ListVmEventsParams = {},
    overrides: RequestOverrides = {},
  ): Promise<VmEventsPage> {
    return this.http.request<VmEventsPage>("GET", apiPath`/api/vms/${name}/events-log`, {
      ...overrides,
      query: { cursor: params.cursor, limit: params.limit },
    });
  }

  /**
   * Iterate every event-log entry, transparently following `next_cursor`
   * across pages. Scope: `vms:read`.
   */
  async *iterEventsLog(
    name: string,
    params: ListVmEventsParams = {},
    overrides: RequestOverrides = {},
  ): AsyncGenerator<VmEvent> {
    let cursor = params.cursor;
    for (;;) {
      const page = await this.eventsLog(name, { ...params, cursor }, overrides);
      for (const event of page.events) yield event;
      if (!page.next_cursor) return;
      cursor = page.next_cursor;
    }
  }

  /**
   * Execute a command in the guest, streaming output. Scope: `vms:exec`.
   * Returns an async generator of `ExecEvent`s parsed from the `200
   * text/event-stream` response — `stdout`/`stderr` carry output chunks
   * (newlines and carriage returns included; concatenate verbatim) — asked
   * for JSON-encoded and decoded here when the server confirms it; the stream ends
   * after exactly one of `exit`/`error`/`paused`.
   * At `opts.timeoutSecs` (30 s when omitted) the guest SIGKILLs the command and
   * everything that stayed in its process group, and the stream ends with `exit`
   * code 124 and `timedOut: true` after the output written before then.
   * For secrets-injected exec (buffered JSON response) use
   * `execWithSecrets` instead. 503 `feature_disabled` never applies here
   * (that's only for the `selector` path).
   */
  /**
   * Refuse an exec with stdin unless the server advertises
   * {@link EXEC_STDIN_MIN_API_VERSION} or later. The version is read from a
   * `GET /api/whoami` (in the contract and served on every listener; every
   * successful answer carries `x-cove-api-version`), from that response rather
   * than the client-wide last-seen value. A missing, zero or unreadable
   * version is refused too: nothing shows the server is new enough.
   */
  private async requireExecStdin(overrides: RequestOverrides): Promise<void> {
    let version: number | undefined;
    try {
      await this.http.request("GET", apiPath`/api/whoami`, {
        signal: overrides.signal,
        timeoutMs: overrides.timeoutMs,
        onApiVersion: (v) => {
          version = v;
        },
      });
    } catch (err) {
      // A deadline or the caller's own abort keeps its identity; only other
      // failures mean "cannot confirm".
      if (err instanceof CoveTimeoutError || isAbortLike(err)) throw err;
      throw new CoveError(
        `could not read the server's API version (${err instanceof Error ? err.message : String(err)}), ` +
          `so cannot confirm it supports exec stdin (API ${EXEC_STDIN_MIN_API_VERSION} or later); nothing was sent`,
      );
    }
    if (!version || version < EXEC_STDIN_MIN_API_VERSION) {
      throw new CoveError(
        `this server (API ${version ?? "unknown"}) does not support exec stdin; upgrade the server to API ` +
          `${EXEC_STDIN_MIN_API_VERSION} or later. An older server would run the command without its input; nothing was sent`,
      );
    }
  }

  async *exec(
    name: string,
    opts: ExecOptions,
    overrides: RequestOverrides = {},
  ): AsyncGenerator<ExecEvent> {
    // cwd/env/user/login need guest agent protocol 9: a VM whose agent is
    // older refuses an exec that carries any of them (the stream's `error`
    // event says so) and runs one without them as before. Unset options are
    // left out of the body, so a plain exec is unchanged on the wire.
    const body: ExecRequestDto = {
      command: opts.command,
      timeout_secs: opts.timeoutSecs,
      cwd: opts.cwd,
      env: opts.env,
      user: opts.user,
      // `false` is the default: left out like the others.
      login: opts.login || undefined,
      ...stdinFields(opts.stdin),
    };
    // An older server would ignore stdin and run the command on empty input.
    if (body.stdin !== undefined || body.stdin_b64 !== undefined) await this.requireExecStdin(overrides);
    // Asks for JSON-string chunks, which carry a carriage return intact. A
    // query parameter, not a header: a released server ignores a parameter it
    // does not know and sends raw chunks, while a request header it does not
    // allow fails the CORS preflight and stops exec in a browser altogether.
    const response = await this.http.requestSSE("POST", apiPath`/api/vms/${name}/exec`, {
      ...overrides,
      query: { [EXEC_ENCODING_QUERY]: "json" },
      body,
    });
    if (!response.body) return;
    const chunk = execChunkDecoder(response.headers);
    for await (const evt of parseSSE(response.body)) {
      switch (evt.event) {
        case "stdout":
          yield { kind: "stdout", data: chunk(evt.data) };
          break;
        case "stderr":
          yield { kind: "stderr", data: chunk(evt.data) };
          break;
        case "exit": {
          const parsed = parseTerminalEvent<{ code: number; timed_out?: boolean }>("exit", evt.data);
          yield { kind: "exit", code: parsed.code, timedOut: parsed.timed_out === true };
          return;
        }
        case "error": {
          const parsed = parseTerminalEvent<{ error: string }>("error", evt.data);
          yield { kind: "error", error: parsed.error };
          return;
        }
        case "paused": {
          const parsed = parseTerminalEvent<{ reason: string; new_state: string }>(
            "paused",
            evt.data,
          );
          yield { kind: "paused", reason: parsed.reason, newState: parsed.new_state };
          return;
        }
        default:
          // Unknown event kind — ignore rather than throw, in case the
          // server adds a new informational event type.
          break;
      }
    }
  }

  /**
   * Run a command in the guest with the selected secrets injected, buffered (not streamed).
   * Scope: `vms:exec`. 503 `feature_disabled` when `[secrets] enabled = false`.
   * `opts.timeoutSecs` is the deadline the server puts on the guest command, 30 s when omitted
   * and at most 3600 (a larger value is refused with 400 `validation_failed`).
   * Past it the guest SIGKILLs the command's whole process group and the result is
   * `exit_code` 124 with `timed_out: true`, carrying the output written before then; a
   * `setup_tag` selector's secrets are still wiped. A command that exits 124 on its own has
   * `timed_out: false`. `overrides.timeoutMs` bounds the whole HTTP request, and this call is
   * buffered, so keep it longer than `timeoutSecs`.
   *
   * A `setup_tag` run has two more 503s. `unavailable` means the command did not run (the wipe
   * its setup secrets owe the guest could not be recorded): run the same call again.
   * `setup_wipe_unconfirmed` (`SetupWipeUnconfirmedError`) means the command ran, its output is
   * not returned, and its setup secrets are deleted from the host while their removal from the VM
   * is retried: do not run it again expecting those secrets. When the message says the secrets are
   * not confirmed deleted, delete them with `cove secret unset`. A 500 during a `setup_tag` run means
   * the command may have run (the exec failed after the secrets were sent): do not run it again
   * blindly.
   */
  execWithSecrets(
    name: string,
    opts: ExecWithSecretsOptions,
    overrides: RequestOverrides = {},
  ): Promise<ExecOutputDto> {
    const body: ExecWithSecretsRequest = {
      command: opts.command,
      selector: opts.selector,
      timeout_secs: opts.timeoutSecs,
    };
    return this.http.request<ExecOutputDto>(
      "POST",
      apiPath`/api/vms/${name}/exec-with-secrets`,
      { ...overrides, body },
    );
  }

  /**
   * Convenience wrapper over `exec` that drains the stream and resolves to
   * the collected `{stdout, stderr, exitCode, timedOut}`. Throws `CoveError` if the
   * stream ends in `error` or `paused` instead of `exit`. A command killed at its
   * `timeoutSecs` deadline resolves with `exitCode` 124 and `timedOut: true` (it used
   * to throw `exec failed: command timed out after Ns`).
   */
  async execCollect(
    name: string,
    opts: ExecOptions,
    overrides: RequestOverrides = {},
  ): Promise<ExecCollectResult> {
    let stdout = "";
    let stderr = "";
    for await (const evt of this.exec(name, opts, overrides)) {
      if (evt.kind === "stdout") {
        stdout += evt.data;
      } else if (evt.kind === "stderr") {
        stderr += evt.data;
      } else if (evt.kind === "exit") {
        return { stdout, stderr, exitCode: evt.code, timedOut: evt.timedOut };
      } else if (evt.kind === "error") {
        throw new CoveError(`exec failed: ${evt.error}`);
      } else if (evt.kind === "paused") {
        throw new CoveError(
          `exec interrupted: VM left Running mid-exec (${evt.reason}, new state: ${evt.newState})`,
        );
      }
    }
    throw new CoveError("exec stream ended without a terminal event");
  }
}
