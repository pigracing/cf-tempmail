import PostalMime from "postal-mime";

export interface Env {
  DB: D1Database;
  MAIL_DOMAIN: string;
  API_TOKEN?: string;
  ALLOW_UNREGISTERED?: string;
}

type MailboxRow = {
  id: string;
  address: string;
  created_at: string;
  expire_at: string | null;
};

type MessageRow = {
  id: string;
  mailbox_id: string;
  from_addr: string | null;
  to_addr: string | null;
  subject: string | null;
  date: string | null;
  text: string | null;
  html: string | null;
  codes: string | null;
  created_at: string;
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const TEXT_LIMIT = 20000;
const HTML_LIMIT = 20000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "");

    if (pathname === "" || pathname === "/") {
      return json({ ok: true, service: "cf-mailbox-worker" }, 200);
    }

    if (pathname === "/health") {
      return json({ ok: true }, 200);
    }

    if (!pathname.startsWith("/api/")) {
      return notFound();
    }

    const authError = requireAuth(request, env);
    if (authError) {
      return authError;
    }

    const segments = pathname.split("/").filter(Boolean);
    if (segments[1] !== "mailboxes") {
      return notFound();
    }

    // /api/mailboxes
    if (segments.length === 2) {
      if (request.method === "POST") {
        return handleCreateMailbox(request, env);
      }
      return methodNotAllowed(["POST"]);
    }

    const mailboxId = segments[2];
    if (!isValidMailboxId(mailboxId)) {
      return badRequest("Invalid mailbox id");
    }

    // /api/mailboxes/:id
    if (segments.length === 3) {
      if (request.method === "GET") {
        return handleGetMailbox(mailboxId, env);
      }
      return methodNotAllowed(["GET"]);
    }

    // /api/mailboxes/:id/messages
    if (segments.length === 4 && segments[3] === "messages") {
      if (request.method === "GET") {
        return handleListMessages(mailboxId, url, env);
      }
      return methodNotAllowed(["GET"]);
    }

    // /api/mailboxes/:id/messages/:msgId
    if (segments.length === 5 && segments[3] === "messages") {
      if (request.method === "GET") {
        const msgId = segments[4];
        return handleGetMessage(mailboxId, msgId, env);
      }
      return methodNotAllowed(["GET"]);
    }

    return notFound();
  },

  async email(message: EmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleIncomingEmail(message, env));
  },
};

async function handleCreateMailbox(request: Request, env: Env): Promise<Response> {
  const payload = await parseJson(request);
  const requestedId = typeof payload?.id === "string" ? payload.id.trim().toLowerCase() : "";

  let mailboxId = requestedId;
  if (!mailboxId) {
    mailboxId = generateMailboxId();
  }

  if (!isValidMailboxId(mailboxId)) {
    return badRequest("Invalid mailbox id");
  }

  const now = new Date().toISOString();

  try {
    if (requestedId) {
      const existing = await env.DB.prepare("SELECT id FROM mailboxes WHERE id = ?")
        .bind(mailboxId)
        .first<MailboxRow>();
      if (existing) {
        return conflict("Mailbox already exists");
      }
    } else {
      // If random id collided, try a few times before giving up.
      for (let i = 0; i < 5; i += 1) {
        const existing = await env.DB.prepare("SELECT id FROM mailboxes WHERE id = ?")
          .bind(mailboxId)
          .first<MailboxRow>();
        if (!existing) break;
        mailboxId = generateMailboxId();
      }
    }

    const address = `${mailboxId}@${env.MAIL_DOMAIN}`;

    await env.DB.prepare(
      "INSERT INTO mailboxes (id, address, created_at) VALUES (?, ?, ?)"
    )
      .bind(mailboxId, address, now)
      .run();

    return json({ id: mailboxId, address, created_at: now }, 201);
  } catch (err) {
    return serverError(err);
  }
}

async function handleGetMailbox(mailboxId: string, env: Env): Promise<Response> {
  try {
    const mailbox = await env.DB.prepare(
      "SELECT id, address, created_at, expire_at FROM mailboxes WHERE id = ?"
    )
      .bind(mailboxId)
      .first<MailboxRow>();

    if (!mailbox) {
      return notFound("Mailbox not found");
    }

    return json(mailbox, 200);
  } catch (err) {
    return serverError(err);
  }
}

async function handleListMessages(mailboxId: string, url: URL, env: Env): Promise<Response> {
  const limit = clampNumber(url.searchParams.get("limit"), 1, 100, 50);

  try {
    const mailbox = await env.DB.prepare("SELECT id FROM mailboxes WHERE id = ?")
      .bind(mailboxId)
      .first<MailboxRow>();
    if (!mailbox) {
      return notFound("Mailbox not found");
    }

    const result = await env.DB.prepare(
      `SELECT id, from_addr, to_addr, subject, date, codes, created_at,
        substr(text, 1, 200) AS text_preview
       FROM messages
       WHERE mailbox_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
      .bind(mailboxId, limit)
      .all<MessageRow & { text_preview: string | null }>();

    const messages = (result.results || []).map((row) => ({
      ...row,
      codes: parseCodes(row.codes),
    }));

    return json({ mailbox_id: mailboxId, messages }, 200);
  } catch (err) {
    return serverError(err);
  }
}

async function handleGetMessage(mailboxId: string, msgId: string, env: Env): Promise<Response> {
  try {
    const row = await env.DB.prepare(
      "SELECT * FROM messages WHERE mailbox_id = ? AND id = ?"
    )
      .bind(mailboxId, msgId)
      .first<MessageRow>();

    if (!row) {
      return notFound("Message not found");
    }

    return json(
      {
        ...row,
        codes: parseCodes(row.codes),
      },
      200
    );
  } catch (err) {
    return serverError(err);
  }
}

async function handleIncomingEmail(message: EmailMessage, env: Env): Promise<void> {
  try {
    const mailboxId = resolveMailboxId(message, env.MAIL_DOMAIN);
    if (!mailboxId) {
      return;
    }

    if (!isValidMailboxId(mailboxId)) {
      message.setReject?.("Invalid mailbox");
      return;
    }

    const mailboxExists = await env.DB.prepare(
      "SELECT id FROM mailboxes WHERE id = ?"
    )
      .bind(mailboxId)
      .first<MailboxRow>();

    if (!mailboxExists) {
      const allow = (env.ALLOW_UNREGISTERED || "").toLowerCase() === "true";
      if (!allow) {
        message.setReject?.("Mailbox not found");
        return;
      }

      const now = new Date().toISOString();
      await env.DB.prepare(
        "INSERT INTO mailboxes (id, address, created_at) VALUES (?, ?, ?)"
      )
        .bind(mailboxId, `${mailboxId}@${env.MAIL_DOMAIN}`, now)
        .run();
    }

    const raw = await new Response(message.raw).arrayBuffer();
    const parser = new PostalMime();
    const parsed = await parser.parse(raw);

    const subject = parsed.subject || "";
    const text = (parsed.text || "").slice(0, TEXT_LIMIT);
    const html = (parsed.html || "").slice(0, HTML_LIMIT);
    const codes = extractCodes(subject, text);

    const msgId = crypto.randomUUID();
    const now = new Date().toISOString();
    const date = parsed.date ? new Date(parsed.date).toISOString() : now;

    const fromAddr = formatAddress(parsed.from) || normalizeAddress(message.from);
    const toAddr = formatAddressList(parsed.to) || normalizeAddressList(message.to);

    await env.DB.prepare(
      "INSERT INTO messages (id, mailbox_id, from_addr, to_addr, subject, date, text, html, codes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(
        msgId,
        mailboxId,
        fromAddr,
        toAddr,
        subject,
        date,
        text,
        html,
        JSON.stringify(codes),
        now
      )
      .run();
  } catch (err) {
    console.error("Email processing failed", err);
  }
}

function requireAuth(request: Request, env: Env): Response | null {
  if (!env.API_TOKEN) {
    return null;
  }
  const header = request.headers.get("Authorization");
  if (!header || header !== `Bearer ${env.API_TOKEN}`) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }
  return null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

function notFound(message = "Not found"): Response {
  return json({ ok: false, error: message }, 404);
}

function badRequest(message: string): Response {
  return json({ ok: false, error: message }, 400);
}

function conflict(message: string): Response {
  return json({ ok: false, error: message }, 409);
}

function methodNotAllowed(allow: string[]): Response {
  return new Response(null, {
    status: 405,
    headers: {
      Allow: allow.join(", "),
      ...CORS_HEADERS,
    },
  });
}

function serverError(err: unknown): Response {
  console.error("API error", err);
  return json({ ok: false, error: "Internal server error" }, 500);
}

function parseJson(request: Request): Promise<any> {
  return request.json().catch(() => ({}));
}

function generateMailboxId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `m${hex}`;
}

function isValidMailboxId(value: string): boolean {
  if (!value) return false;
  if (value.length < 3 || value.length > 32) return false;
  return /^[a-z0-9][a-z0-9._-]*$/.test(value);
}

function clampNumber(value: string | null, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(num, min), max);
}

function resolveMailboxId(message: EmailMessage, domain: string): string | null {
  const targets = normalizeAddressList(message.to);
  if (targets.length === 0) return null;

  const lowerDomain = domain.toLowerCase();
  const matched = targets.find((addr) => addr.toLowerCase().endsWith(`@${lowerDomain}`));
  const selected = matched || targets[0];
  const atIndex = selected.indexOf("@");
  if (atIndex <= 0) return null;
  return selected.slice(0, atIndex).toLowerCase();
}

function normalizeAddress(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const record = value as { address?: string; email?: string };
    return record.address || record.email || null;
  }
  return null;
}

function normalizeAddressList(value: unknown): string[] {
  if (!value) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeAddress(item))
      .filter((item): item is string => Boolean(item));
  }
  const single = normalizeAddress(value);
  return single ? [single] : [];
}

function formatAddress(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  const record = value as { name?: string; address?: string };
  if (!record.address) return null;
  if (record.name) {
    return `${record.name} <${record.address}>`;
  }
  return record.address;
}

function formatAddressList(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const formatted = value.map(formatAddress).filter((v): v is string => Boolean(v));
    return formatted.length ? formatted.join(", ") : null;
  }
  return formatAddress(value);
}

function extractCodes(subject: string, text: string): string[] {
  const content = `${subject}\n${text}`.trim();
  if (!content) return [];

  const patterns = [
    /(?:verification code|security code|passcode|otp|code|\u9a8c\u8bc1\u7801|\u6821\u9a8c\u7801|\u52a8\u6001\u7801)\D{0,12}(\d{4,8})/gi,
    /\b\d{4,8}\b/g,
  ];

  const found = new Set<string>();
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content))) {
      const code = match[1] || match[0];
      if (code) {
        found.add(code);
      }
    }
  }

  return Array.from(found);
}

function parseCodes(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
