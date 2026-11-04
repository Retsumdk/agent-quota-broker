/**
 * Zero-dependency HTTP API over the broker. Reads are open; writes require a
 * bearer token (AQB_TOKEN). When AQB_TOKEN is unset the server still serves
 * reads but every write returns 503 degraded.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { timingSafeEqual } from "crypto";
import { QuotaBroker, NotFoundError, ValidationError } from "./engine.js";
import { StoreError } from "./store.js";

export interface ServerOptions {
  port: number;
  file: string;
}

const BODY_LIMIT = 1024 * 1024;

function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = Buffer.from(a, "utf8");
  const bBytes = Buffer.from(b, "utf8");
  if (aBytes.length !== bBytes.length) return false;
  return timingSafeEqual(aBytes, bBytes);
}

function authorized(req: IncomingMessage): boolean {
  const secret = process.env["AQB_TOKEN"];
  if (!secret || secret === "") return false;
  const header = req.headers["authorization"];
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  return constantTimeEqual(header.slice(7), secret);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new ValidationError("request body exceeds 1MB"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, null, 2));
}

export function startServer(options: ServerOptions): Server {
  const broker = new QuotaBroker(options.file);
  const server = createServer((req, res) => {
    void handle(req, res, broker);
  });
  server.listen(options.port);
  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse, broker: QuotaBroker): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  try {
    if (method === "GET") {
      if (path === "/health") {
        const degraded = !process.env["AQB_TOKEN"];
        send(res, 200, { status: degraded ? "degraded" : "ok", service: "agent-quota-broker", pools: broker.pools().length });
        return;
      }
      if (path === "/verify") {
        send(res, 200, broker.verify());
        return;
      }
      if (path === "/pools") {
        send(res, 200, { pools: broker.pools() });
        return;
      }
      const poolMatch = /^\/pools\/([^/]+)$/.exec(path);
      if (poolMatch) {
        send(res, 200, broker.pool(decodeURIComponent(poolMatch[1] as string)));
        return;
      }
      send(res, 404, { error: `no route for ${method} ${path}` });
      return;
    }

    if (method === "POST") {
      if (!authorized(req)) {
        if (!process.env["AQB_TOKEN"]) {
          send(res, 503, { error: "write endpoints disabled: AQB_TOKEN is not set (reads remain available)" });
        } else {
          send(res, 401, { error: "unauthorized" });
        }
        return;
      }
      const body = await readBody(req);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(body) as Record<string, unknown>;
      } catch {
        send(res, 400, { error: "invalid JSON body" });
        return;
      }
      const str = (key: string, what: string): string => {
        const value = payload[key];
        if (typeof value !== "string" || value === "") throw new ValidationError(`${what} is required`);
        return value;
      };
      const int = (key: string, what: string): number => {
        const value = payload[key];
        if (typeof value !== "number" || !Number.isInteger(value)) throw new ValidationError(`${what} must be an integer`);
        return value;
      };

      if (path === "/pools") {
        const pool = broker.createPool({
          resource: str("resource", "resource"),
          budget: int("budget", "budget"),
          policy: str("policy", "policy") as never,
          windowSeconds: int("windowSeconds", "windowSeconds"),
        });
        send(res, 201, { pool });
        return;
      }
      const enroll = /^\/pools\/([^/]+)\/enroll$/.exec(path);
      if (enroll) {
        send(res, 201, {
          enrollment: broker.enroll(decodeURIComponent(enroll[1] as string), {
            agentId: str("agentId", "agentId"),
            weight: payload["weight"] === undefined ? undefined : int("weight", "weight"),
            priority: payload["priority"] === undefined ? undefined : int("priority", "priority"),
            demand: payload["demand"] === undefined ? undefined : int("demand", "demand"),
          }),
        });
        return;
      }
      const grant = /^\/pools\/([^/]+)\/grant$/.exec(path);
      if (grant) {
        send(res, 200, { grant: broker.grant(decodeURIComponent(grant[1] as string)) });
        return;
      }
      const draw = /^\/pools\/([^/]+)\/draw$/.exec(path);
      if (draw) {
        send(res, 201, {
          lease: broker.draw(decodeURIComponent(draw[1] as string), {
            agentId: str("agentId", "agentId"),
            units: int("units", "units"),
            ttlSeconds: payload["ttlSeconds"] === undefined ? 300 : int("ttlSeconds", "ttlSeconds"),
          }),
        });
        return;
      }
      const usage = /^\/leases\/([^/]+)\/usage$/.exec(path);
      if (usage) {
        send(res, 200, broker.usage(decodeURIComponent(usage[1] as string), { used: int("used", "used") }));
        return;
      }
      const release = /^\/leases\/([^/]+)\/release$/.exec(path);
      if (release) {
        send(res, 200, broker.release(decodeURIComponent(release[1] as string)));
        return;
      }
      const settle = /^\/pools\/([^/]+)\/settle$/.exec(path);
      if (settle) {
        send(res, 200, { settle: broker.settle(decodeURIComponent(settle[1] as string)) });
        return;
      }
      send(res, 404, { error: `no route for ${method} ${path}` });
      return;
    }

    send(res, 405, { error: `method ${method} not allowed` });
  } catch (error) {
    if (error instanceof ValidationError) send(res, 400, { error: error.message });
    else if (error instanceof NotFoundError) send(res, 404, { error: error.message });
    else if (error instanceof StoreError) send(res, 500, { error: error.message });
    else send(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
}
