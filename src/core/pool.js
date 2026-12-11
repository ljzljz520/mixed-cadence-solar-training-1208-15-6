// Minimal fixed-size worker pool built on worker_threads.
//
// Workers are spawned once and reused. Each task is a {type, payload} message;
// the worker replies with {ok, result} or {ok:false, error}. The pool reports
// how many workers it actually started, so the benchmark can respect the
// available parallelism (e.g. 4 under `taskset -c 0-3`).

import { Worker } from "node:worker_threads";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";

const WORKER_URL = new URL("./worker.js", import.meta.url);

export class WorkerPool {
  constructor(size) {
    this.size = Math.max(1, size | 0);
    this.workers = [];
    this.idle = [];
    this.queue = [];
  }

  async start() {
    for (let i = 0; i < this.size; i++) {
      // Strip inherited flags like --input-type so the file-based worker starts
      // cleanly regardless of how the parent process was launched.
      const w = new Worker(fileURLToPath(WORKER_URL), { execArgv: [] });
      const slot = { worker: w, task: null };
      w.on("message", (msg) => this.#onMessage(slot, msg));
      w.on("error", (err) => this.#onError(slot, err));
      this.workers.push(slot);
      this.idle.push(slot);
    }
    return this;
  }

  #onMessage(slot, msg) {
    const task = slot.task;
    slot.task = null;
    this.idle.push(slot);
    if (!task) return;
    if (msg.ok) task.resolve(msg.result);
    else task.reject(new Error(msg.error));
    this.#drain();
  }

  #onError(slot, err) {
    const task = slot.task;
    slot.task = null;
    if (task) task.reject(err);
    const at = this.idle.indexOf(slot);
    if (at >= 0) this.idle.splice(at, 1);
    this.#drain();
  }

  #drain() {
    while (this.queue.length && this.idle.length) {
      const slot = this.idle.pop();
      const task = this.queue.shift();
      slot.task = task;
      slot.worker.postMessage(task.message);
    }
  }

  run(type, payload, transfer = []) {
    return new Promise((resolve, reject) => {
      this.queue.push({ message: { type, payload }, resolve, reject });
      this.#drain();
    });
  }

  // Run a set of tasks and resolve with results in input order.
  runAll(tasks) {
    return Promise.all(tasks.map((t) => this.run(t.type, t.payload)));
  }

  async close() {
    await Promise.all(this.workers.map((s) => s.worker.terminate()));
    this.workers.length = 0;
    this.idle.length = 0;
  }
}

export function availableWorkers() {
  // Respect CPU affinity (taskset) and container CPU limits.
  return Math.max(1, typeof cpus === "function" ? osParallelism() : 1);
}

import os from "node:os";
function osParallelism() {
  if (typeof os.availableParallelism === "function") return os.availableParallelism();
  return os.cpus().length;
}
