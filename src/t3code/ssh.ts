import { spawn } from "node:child_process";
import { REMOTE_SHELL_READER } from "./remote-shell.js";
import { REMOTE_USAGE_READER } from "./remote-usage.js";

export type T3SshConnection = { host: string; environmentId: string; token: string };

export class T3CredentialRejectedError extends Error {
  override name = "T3CredentialRejectedError";
}

export class T3SshUnavailableError extends Error {
  override name = "T3SshUnavailableError";
}

// Distinct remote exit status for an HTTP 401/403 from the remote T3 server.
const CREDENTIAL_REJECTED_EXIT = 3;
// Distinct remote exit status for the remote reader's own wall-clock deadline.
const REMOTE_DEADLINE_EXIT = 4;

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// Read only through the authenticated SSH host, never a network HTTP origin.
// Pairing uses the already-running server's official CLI; it never starts a service.
const T3_REMOTE_SCRIPT = `import json, os, stat, sys, subprocess, urllib.error, urllib.request, urllib.parse
class NoRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self, *args): raise ValueError("redirect")
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
def request(path, token=None):
 headers = {"x-t3-orchestration-protocol":"2"}
 if token: headers["Authorization"] = "Bearer " + token
 with opener.open(urllib.request.Request(origin + path, headers=headers), timeout=7) as response:
  raw = response.read(${MAX_RESPONSE_BYTES + 1})
  if len(raw) > ${MAX_RESPONSE_BYTES}: raise ValueError("size")
  return json.loads(raw)
${REMOTE_SHELL_READER}
${REMOTE_USAGE_READER}
try:
 data = json.loads(sys.stdin.read(16385))
 root = os.path.expanduser("~/.t3/userdata")
 path = root + "/server-runtime.json"
 flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
 fd = os.open(path, flags)
 try:
  info = os.fstat(fd)
  if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > 16384: raise ValueError("runtime")
  chunks = []
  remaining = 16385
  while remaining > 0:
   chunk = os.read(fd, remaining)
   if not chunk: break
   chunks.append(chunk)
   remaining -= len(chunk)
  raw = b"".join(chunks)
  if len(raw) > 16384: raise ValueError("runtime")
 finally:
  os.close(fd)
 runtime = json.loads(raw.decode("utf-8"))
 pid = runtime.get("pid") if isinstance(runtime, dict) else None
 if type(pid) is not int or not 0 < pid <= 2147483647: raise ValueError("pid")
 origin = runtime["origin"]
 url = urllib.parse.urlsplit(origin)
 if runtime["version"] != 1 or url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1") or url.username or url.password or url.path or url.query or url.fragment: raise ValueError("origin")
 os.kill(pid, 0)
 with open(root + "/environment-id") as file: identity = file.read().strip()
 if data.get("pair"):
  process_dir = "/proc/" + str(pid)
  if os.stat(process_dir).st_uid != os.getuid(): raise ValueError("owner")
  executable = os.readlink(process_dir + "/exe")
  if os.path.basename(executable) != "t3": raise ValueError("executable")
  issued = subprocess.run([executable, "auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "3650d", "--label", "AgentDeck", "--json"], capture_output=True, timeout=5, check=True)
  session = json.loads(issued.stdout)
  if session.get("method") != "bearer-access-token" or session.get("scopes") != ["orchestration:read"]: raise ValueError("scope")
  token = session["token"]
  verified = request("/api/auth/session", token=token)
  if not verified.get("authenticated") or verified.get("sessionMethod") != "bearer-access-token" or verified.get("scopes") != ["orchestration:read"]: raise ValueError("scope")
  read_shell(token, data["observedAt"])
  print(json.dumps({"environmentId":identity, "token":token}))
 else:
  if identity != data["environmentId"]: raise ValueError("identity")
  print(json.dumps(read_usage(data["token"]) if data.get("usage") else read_shell(data["token"], data["observedAt"])))
except urllib.error.HTTPError as error:
 sys.exit(${CREDENTIAL_REJECTED_EXIT} if error.code in (401, 403) else 1)
except TimeoutError:
 sys.exit(${REMOTE_DEADLINE_EXIT})
except Exception:
 sys.exit(1)
`;

export function validateSshHost(host: unknown): asserts host is string {
  if (typeof host !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,255}$/u.test(host))
    throw new Error("Invalid T3 SSH host");
}

export function validateSshConnection(value: unknown): T3SshConnection {
  const connection = value as Partial<T3SshConnection> | null;
  if (
    !connection ||
    typeof connection.environmentId !== "string" ||
    !/^[A-Za-z0-9-]{1,128}$/u.test(connection.environmentId) ||
    typeof connection.token !== "string" ||
    !/^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/u.test(connection.token)
  )
    throw new Error("Invalid T3 SSH connection");
  validateSshHost(connection.host);
  return connection as T3SshConnection;
}

export type SavedSshEntry = { index: number; connection: T3SshConnection };

// The saved list is all-or-nothing past eight entries. Otherwise each entry is validated
// independently, and the first valid entry for an environment is the one admitted.
export function readSavedSshConnections(value: unknown): { entries: SavedSshEntry[]; invalid: boolean } {
  if (value === undefined) return { entries: [], invalid: false };
  if (!Array.isArray(value) || value.length > 8) return { entries: [], invalid: true };
  const entries: SavedSshEntry[] = [];
  const environments = new Set<string>();
  let invalid = false;
  for (const [index, entry] of value.entries()) {
    try {
      const connection = validateSshConnection(entry);
      if (environments.has(connection.environmentId)) {
        invalid = true;
        continue;
      }
      environments.add(connection.environmentId);
      entries.push({ index, connection });
    } catch {
      invalid = true;
    }
  }
  return { entries, invalid };
}

export async function t3SshRequest(host: string, input: object, signal: AbortSignal): Promise<unknown> {
  // Validate a single saved SSH alias; no user command or SSH options are accepted.
  validateSshHost(host);
  const command = `python3 -c '${T3_REMOTE_SCRIPT.replaceAll("'", "'\\''")}'`;
  // A loaded remote server can need several seconds to serialize a large shell. This deadline kills
  // the local SSH process; the remote reader's own 7 s deadline bounds it after an SSH disconnect.
  const deadline = AbortSignal.timeout("pair" in input ? 10_000 : 8_000);
  const child = spawn(
    "/usr/bin/ssh",
    [
      "-T",
      "-a",
      "-x",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ConnectTimeout=4",
      "-o",
      "RemoteCommand=none",
      "-o",
      "RequestTTY=no",
      "-o",
      "PermitLocalCommand=no",
      "-o",
      "ClearAllForwardings=yes",
      host,
      command,
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.any([signal, deadline]),
    },
  );
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ ...input, observedAt: Date.now() }));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const deadlineError = () =>
      deadline.reason instanceof Error && deadline.reason.name === "TimeoutError"
        ? deadline.reason
        : new DOMException("T3 SSH request timed out", "TimeoutError");
    let settled = false;
    const cleanup = () => {
      child.stdout.off("data", onData);
      child.off("close", onClose);
      // A late abort can still emit an error on an already-settled child.
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (value: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const failIfAborted = () => {
      if (deadline.aborted) {
        fail(deadlineError());
        return true;
      }
      if (signal.aborted) {
        fail(signal.reason);
        return true;
      }
      return false;
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        fail(new Error("T3 SSH response too large"));
        child.stdout.destroy();
        child.kill();
      } else chunks.push(chunk);
    };
    const onError = () => {
      if (failIfAborted()) return;
      fail(new T3SshUnavailableError("T3 SSH unavailable"));
    };
    const onClose = (code: number | null) => {
      if (failIfAborted()) return;
      if (code === REMOTE_DEADLINE_EXIT) return fail(deadlineError());
      if (code === CREDENTIAL_REJECTED_EXIT) return fail(new T3CredentialRejectedError("T3 SSH credential rejected"));
      if (code !== 0) return fail(new T3SshUnavailableError("T3 SSH unavailable"));
      try {
        succeed(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        fail(new Error("Invalid T3 SSH response"));
      }
    };
    child.stdout.on("data", onData);
    child.on("error", onError);
    child.on("close", onClose);
  });
}
