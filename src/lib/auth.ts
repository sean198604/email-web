import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import { cookies, headers } from "next/headers";
import { prisma } from "./db";
import { DEFAULT_TEMPLATES } from "./default-templates";

const TOKEN_KEY = "email-token";

function getJwtSecret(): Uint8Array {
  const value = process.env.JWT_SECRET;
  if (!value || value.length < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 characters");
  }
  return new TextEncoder().encode(value);
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export interface TokenPayload {
  userId: string;
  email: string;
  role: string;
  [key: string]: string;
}

export async function signToken(payload: TokenPayload): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(getJwtSecret());
}

export async function verifyToken(token: string): Promise<TokenPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getJwtSecret());
    return {
      userId: payload.userId as string,
      email: payload.email as string,
      role: payload.role as string,
    };
  } catch {
    return null;
  }
}

export async function setAuthCookie(token: string) {
  const cookieStore = await cookies();
  // 是否启用 Secure cookie：
  // - 显式设置 COOKIE_SECURE=true/false 时优先
  // - 未设置时回退为 NODE_ENV==="production"
  // 注意：通过 http://(非 HTTPS) 访问时浏览器会拒绝保存 Secure cookie，
  // 导致登录后无法保持会话，因此局域网/HTTP 部署需设 COOKIE_SECURE=false
  const secure =
    process.env.COOKIE_SECURE === "true" ||
    (process.env.COOKIE_SECURE !== "false" && process.env.NODE_ENV === "production");
  cookieStore.set(TOKEN_KEY, token, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7 days
  });
}

export async function clearAuthCookie() {
  const cookieStore = await cookies();
  cookieStore.delete(TOKEN_KEY);
}

// ==================== 统一登录（sean-sso 网关） ====================

const USER_FIELDS = {
  id: true,
  email: true,
  name: true,
  role: true,
  createdAt: true,
} as const;

interface SsoIdentity {
  username: string;
  email: string | null;
  roles: string[];
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 读取网关注入的 SSO 身份。
 * Nginx 的 auth_request 校验过 *.seans.cc.cd 的统一会话后，会把 X-SSO-User /
 * X-SSO-Email / X-SSO-Roles 注入到进入应用的每个请求；X-SSO-Secret 是应用与
 * 网关的共享密钥，用来确认这些头确实来自网关，而不是外部伪造。
 */
function readSsoIdentity(incoming: Headers): SsoIdentity | null {
  const expected = process.env.SSO_HEADER_SECRET;
  if (!expected) return null;
  if (incoming.get("x-sso-secret") !== expected) return null;

  const rawUser = incoming.get("x-sso-user");
  if (!rawUser) return null;

  const username = safeDecode(rawUser).trim();
  if (!username) return null;

  const roles = safeDecode(incoming.get("x-sso-roles") || "")
    .split(/[,\s]+/)
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);

  const email = safeDecode(incoming.get("x-sso-email") || "").trim().toLowerCase() || null;

  return { username, email, roles };
}

/** 管理员名单（逗号分隔，默认 sean），SSO 角色里带 admin 的也一并认。 */
function isSsoAdmin(identity: SsoIdentity): boolean {
  const admins = (process.env.SSO_ADMIN_USERS || "sean")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (admins.includes(identity.username.toLowerCase())) return true;
  return identity.roles.includes("admin");
}

/** SSO 身份 → 本地账号邮箱：优先用 SSO 真实邮箱，否则按用户名 + 域名生成。 */
function ssoEmailFor(identity: SsoIdentity): string {
  if (identity.email) return identity.email;
  const domain = process.env.SSO_EMAIL_DOMAIN || "seans.cc.cd";
  const local = identity.username.toLowerCase().replace(/[^a-z0-9._-]/g, "");
  return `${local || "user"}@${domain}`;
}

async function seedDefaultTemplates(userId: string) {
  try {
    await prisma.template.createMany({
      data: DEFAULT_TEMPLATES.map((t) => ({
        userId,
        name: t.name,
        subject: t.subject,
        htmlContent: t.htmlContent,
        textContent: t.textContent ?? null,
        category: t.category ?? null,
        variables: "[]",
      })),
    });
  } catch (seedError) {
    console.error("Seed default templates on SSO login error:", seedError);
  }
}

/**
 * 多用户模式：每个 SSO 账号对应本系统的一个独立账号，数据天然按 userId 隔离。
 * - 管理员（sean）→ role=admin，可进后台看全站用户与发送记录；
 * - 注册用户 → role=user，登录后即拥有自己的工作台（联系人/模板/发件账号各自独立）。
 * 首次登录自动建号并播种默认模板，不需要再单独填写邮箱密码。
 */
async function ensureSsoUser(identity: SsoIdentity) {
  const email = ssoEmailFor(identity);
  const role = isSsoAdmin(identity) ? "admin" : "user";

  const existing = await prisma.user.findUnique({ where: { email }, select: USER_FIELDS });
  if (existing) {
    // 网关是身份的权威来源：角色被调整过就同步回来
    if (existing.role !== role) {
      return prisma.user.update({ where: { id: existing.id }, data: { role }, select: USER_FIELDS });
    }
    return existing;
  }

  // 兼容早期单用户模式：旧账号挂在固定邮箱上（name 与 SSO 用户名一致），
  // 直接接管这一行，历史数据（模板、账号、任务）不丢。
  const legacyEmail = process.env.SSO_USER_EMAIL;
  if (legacyEmail && legacyEmail.toLowerCase() !== email) {
    const legacy = await prisma.user.findUnique({
      where: { email: legacyEmail.toLowerCase() },
      select: USER_FIELDS,
    });
    if (legacy && (legacy.name || "").toLowerCase() === identity.username.toLowerCase()) {
      try {
        return await prisma.user.update({
          where: { id: legacy.id },
          data: { email, role },
          select: USER_FIELDS,
        });
      } catch {
        // 目标邮箱已被占用，退回到旧账号继续用
        return prisma.user.update({ where: { id: legacy.id }, data: { role }, select: USER_FIELDS });
      }
    }
  }

  try {
    const created = await prisma.user.create({
      data: {
        email,
        name: identity.username,
        // SSO 已负责身份校验，本地密码只用于兜底直连调试，随机生成即可
        password: await hashPassword(crypto.randomUUID()),
        role,
      },
      select: USER_FIELDS,
    });

    await seedDefaultTemplates(created.id);
    return created;
  } catch (error) {
    // 并发首个请求可能同时建号，撞唯一索引后重新读取即可
    const again = await prisma.user.findUnique({ where: { email }, select: USER_FIELDS });
    if (again) return again;
    throw error;
  }
}

export async function getCurrentUser() {
  // 1) 统一登录直通：经网关进来的请求天然带着身份，无需邮箱/密码，也无需再登一次
  const identity = readSsoIdentity(await headers());
  if (identity) {
    return ensureSsoUser(identity);
  }

  // 2) 兼容旧的本站 token 会话（直连 127.0.0.1:5051 调试、或未接网关时使用）
  const cookieStore = await cookies();
  const token = cookieStore.get(TOKEN_KEY)?.value;
  if (!token) return null;

  const payload = await verifyToken(token);
  if (!payload) return null;

  return prisma.user.findUnique({
    where: { id: payload.userId },
    select: USER_FIELDS,
  });
}

export async function requireAuth() {
  const user = await getCurrentUser();
  if (!user) {
    throw new Error("Unauthorized");
  }
  return user;
}

export async function requireAdmin() {
  const user = await getCurrentUser();
  if (!user) {
    throw new Error("Unauthorized");
  }
  if (user.role !== "admin") {
    throw new Error("Forbidden");
  }
  return user;
}
