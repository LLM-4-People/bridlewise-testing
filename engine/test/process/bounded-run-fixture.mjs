/**
 * Fixed native children for bounded-run.test.ts. This fixture intentionally has
 * no harness bootstrap or fault policy: TERM and SIGXCPU keep their raw meaning.
 * Paths, timing and the closed behavior selectors arrive as JSON argv data.
 * No input is evaluated, imported, compiled or used as program source.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, renameSync, watch, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const fixturePath = fileURLToPath(import.meta.url);
const config = JSON.parse(process.argv[2]);

function usedCpuMs() {
  const used = process.cpuUsage();
  return (used.user + used.system) / 1_000;
}

function burn(cpuMs) {
  const until = usedCpuMs() + cpuMs;
  while (usedCpuMs() < until) {}
}

function spawnFixture(child, options) {
  return spawn(process.execPath, [fixturePath, JSON.stringify(child)], options);
}

switch (config.role) {
  case "quiet": {
    setTimeout(() => {}, config.lifetimeMs);
    break;
  }
  case "burn": {
    burn(config.cpuMs);
    break;
  }
  case "linger": {
    process.on("SIGTERM", () => { closeSync(1); closeSync(2); });
    const timer = setInterval(() => {
      burn(20);
      if (usedCpuMs() > config.cpuCapMs) clearInterval(timer);
    }, 0);
    break;
  }
  case "leader": {
    const rendezvous = config.rendezvous;
    const grandchild = spawnFixture(config.child, {
      stdio: rendezvous === undefined ? "inherit" : ["ignore", "inherit", "inherit", "ipc"],
      ...(rendezvous?.detached === true ? { detached: true } : {}),
    });
    writeFileSync(config.pidFile, String(grandchild.pid));
    burn(config.leaderBurnMs);
    if (rendezvous === undefined) {
      process.exit(0);
    } else {
      let ready = false;
      let admitted = false;
      const finish = () => {
        if (!ready || admitted || !existsSync(rendezvous.admitFile)) return;
        admitted = true;
        admission.close();
        process.exit(0);
      };
      const admission = watch(dirname(rendezvous.admitFile), finish);
      grandchild.once("message", (message) => {
        if (message === "ready") {
          ready = true;
          writeFileSync(rendezvous.readyFile, "ready");
          finish();
        }
      });
      finish();
    }
    break;
  }
  case "term-exit": {
    process.on("SIGTERM", () => {
      writeFileSync(config.handled, "term");
      process.exit(0);
    });
    setTimeout(() => {
      writeFileSync(config.fallback, "fixture safety only");
      process.exit(73);
    }, config.lifetimeMs);
    writeFileSync(config.leaderPid, String(process.pid));
    let started = false;
    const begin = () => {
      if (started || !existsSync(config.start)) return;
      started = true;
      admission.close();
    };
    const admission = watch(config.directory, begin);
    writeFileSync(config.ready, "ready");
    begin();
    break;
  }
  case "snapshot-release": {
    let ended = false;
    const finish = () => {
      if (ended || !existsSync(config.release)) return;
      ended = true;
      monitor.close();
      process.stdout.write("SNAPSHOT_FROZEN");
    };
    const monitor = watch(config.directory, finish);
    if (config.pidFile !== undefined) writeFileSync(config.pidFile, String(process.pid));
    writeFileSync(config.ready, "ready");
    finish();
    break;
  }
  case "owned-pipe": {
    let done = false;
    const finish = (reason) => {
      if (done) return;
      done = true;
      monitor.close();
      clearTimeout(cleanup);
      if (reason === "cleanup") writeFileSync(config.timedOut, "cleanup only");
      writeFileSync(config.closed + ".next", reason);
      renameSync(config.closed + ".next", config.closed);
      process.exit(reason === "cleanup" ? 71 : 0);
    };
    const release = () => {
      if (existsSync(config.release)) finish("release");
    };
    const monitor = watch(config.directory, release);
    const cleanup = setTimeout(() => finish("cleanup"), config.lifetimeMs);
    process.on("SIGTERM", () => finish("term"));
    process.send("ready");
    release();
    break;
  }
  case "observer-release": {
    let ended = false;
    let cleanup;
    const finish = () => {
      if (ended || !existsSync(config.release)) return;
      ended = true;
      clearTimeout(cleanup);
      monitor.close();
    };
    const monitor = watch(config.directory, finish);
    cleanup = setTimeout(() => {
      if (ended) return;
      ended = true;
      monitor.close();
      process.exitCode = 86;
    }, config.lifetimeMs);
    writeFileSync(config.ready, "ready");
    finish();
    break;
  }
  default:
    throw new TypeError("Unknown bounded-run fixture role");
}
