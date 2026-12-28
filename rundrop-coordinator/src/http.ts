import {
  BadRequestException,
  Catch,
  HttpException,
  type ExceptionFilter,
  type ArgumentsHost,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
export function pagination(query: Request["query"] = {}) {
  function parse(value: unknown, fallback: number, max: number) {
    if (value === undefined) return fallback;
    if (
      typeof value !== "string" ||
      !/^\d+$/.test(value) ||
      Number(value) < 1 ||
      Number(value) > max
    )
      throw new BadRequestException("Invalid pagination");
    return Number(value);
  }
  const page = parse(query.page, 1, 10000),
    take = parse(query.limit, 25, 100);
  return { skip: (page - 1) * take, take };
}
export function headers(req: Request, res: Response, next: NextFunction) {
  const requestId = randomUUID();
  const start = Date.now();
  res.once("finish", () =>
    console.log(
      JSON.stringify({
        time: new Date().toISOString(),
        event: "http",
        requestId,
        method: req.method,
        status: res.statusCode,
        ms: Date.now() - start,
      }),
    ),
  );
  res.set({ "X-Request-Id": requestId, "Cache-Control": "no-store" });
  const send = res.json.bind(res);
  res.json = (body: any) => {
    if (res.statusCode >= 400) {
      const message =
        res.statusCode === 500
          ? "Internal error"
          : body?.message || body?.error || "Request failed";
      return send({ statusCode: res.statusCode, requestId, message });
    }
    return send(body);
  };
  next();
}
@Catch()
export class SafeErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;
    if (error instanceof HttpException) {
      const body = error.getResponse();
      return res
        .status(error.getStatus())
        .json(typeof body === "string" ? { message: body } : body);
    }
    const status = (error as { status?: number })?.status;
    if (status === 400 || status === 413 || status === 415)
      return res
        .status(status)
        .json({ message: "Invalid or oversized request body" });
    console.error(
      "Unhandled API error",
      res.getHeader("X-Request-Id"),
      error instanceof Error ? error.name : "unknown",
    );
    return res.status(500).json({ message: "Internal error" });
  }
}
