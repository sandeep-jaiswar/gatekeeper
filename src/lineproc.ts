// A child process spoken to one line at a time: write a request line, await the next answer line.
// Used for the Lean oracle and for the system under test. Answers are matched to requests in order, so
// requests may be pipelined (several in flight) to a peer that answers each line in turn, like the oracle.
import { spawn, spawnSync, ChildProcessWithoutNullStreams } from "node:child_process";

export class LineProcessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LineProcessError";
  }
}

interface Waiter {
  resolve: (line: string) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class LineProcess {
  private child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private lines: string[] = [];
  private waiters: Waiter[] = [];
  private stderrTail = "";
  private exited: string | undefined;

  constructor(
    readonly label: string,
    command: string,
    args: string[],
    opts: { shell?: boolean; cwd?: string; env?: NodeJS.ProcessEnv } = {},
  ) {
    // On POSIX the child leads its own process group, so a shell command and everything it started can be
    // stopped together; on Windows the tree is stopped with taskkill.
    this.child = spawn(command, args, {
      shell: opts.shell ?? false,
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    this.child.on("error", (e) => this.fail(`${label} could not start: ${e.message}`));
    this.child.on("exit", (code, signal) => this.fail(`${label} exited (${signal ?? `code ${code}`})`));
    // A closed pipe is reported through the exit handler; do not crash the runner on EPIPE.
    this.child.stdin.on("error", () => undefined);
  }

  get alive(): boolean {
    return this.exited === undefined;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let i: number;
    while ((i = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, i).replace(/\r$/, "");
      this.buffer = this.buffer.slice(i + 1);
      if (line.trim() === "") continue;
      const w = this.waiters.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(line);
      } else {
        this.lines.push(line);
      }
    }
  }

  private fail(reason: string): void {
    if (this.exited !== undefined) return;
    const tail = this.stderrTail.trim();
    this.exited = tail ? `${reason}; stderr: ${tail}` : reason;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new LineProcessError(this.exited));
    }
  }

  request(line: string, timeoutMs: number): Promise<string> {
    if (this.exited !== undefined) return Promise.reject(new LineProcessError(this.exited));
    const ready = this.lines.shift();
    if (ready !== undefined) {
      // An answer that arrived without a request: the peer is out of step with the protocol.
      return Promise.reject(new LineProcessError(`${this.label} wrote an unrequested line: ${ready}`));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        this.kill();
        reject(new LineProcessError(`${this.label} did not answer within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
      this.child.stdin.write(line + "\n");
    });
  }

  // Stops the process and every process it started (a shell command line usually starts a grandchild),
  // and releases its pipes so the runner can exit.
  kill(): void {
    this.fail(`${this.label} was stopped`);
    const pid = this.child.pid;
    if (pid !== undefined && this.child.exitCode === null && this.child.signalCode === null) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } else {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          this.child.kill("SIGKILL");
        }
      }
    }
    this.release();
  }

  private release(): void {
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.unref();
  }

  // End of input tells a well-behaved peer to exit; one that does not is stopped after a grace period.
  close(): void {
    if (this.exited !== undefined) {
      this.release();
      return;
    }
    this.child.stdin.end();
    const timer = setTimeout(() => this.kill(), 1000);
    this.child.once("exit", () => {
      clearTimeout(timer);
      this.release();
    });
  }
}
