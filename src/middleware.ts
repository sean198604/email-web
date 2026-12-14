import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { jwtVerify } from "jose";

const JWT_SECRET = process.env.JWT_SECRET;

const PUBLIC_PATHS = ["/login", "/register", "/api/auth/login", "/api/auth/register", "/api/auth/logout"];
// 追踪像素和点击跳转由收件人的邮件客户端请求，不携带登录 Cookie，必须公开访问。
const PUBLIC_PREFIXES = ["/_next/", "/favicon.ico", "/logo.jpg", "/api/auth/", "/api/track/"];

/**
 * 统一登录（sean-sso 网关）：网关校验过 *.seans.cc.cd 的会话后，
 * 会带上 X-SSO-User + X-SSO-Secret。这里只做轻量判断（Edge 环境不能查库），
 * 真正的身份映射在 lib/auth.ts 的 getCurrentUser 里完成。
 */
function hasSsoIdentity(request: NextRequest) {
  const expected = process.env.SSO_HEADER_SECRET;
  if (!expected) return false;
  const user = request.headers.get("x-sso-user");
  const secret = request.headers.get("x-sso-secret");
  return Boolean(user) && secret === expected;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (PUBLIC_PATHS.includes(pathname)) return NextResponse.next();
  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) return NextResponse.next();

  // 网关已认证：直接放行，不再要求本站 cookie —— 一次登录，全站通用
  if (hasSsoIdentity(request)) return NextResponse.next();

  if (!JWT_SECRET || JWT_SECRET.length < 32) {
    return NextResponse.json(
      { error: "Server misconfigured: JWT_SECRET must contain at least 32 characters" },
      { status: 500 }
    );
  }

  const unauthorized = (request: NextRequest) => {
    // API 请求返回 401 JSON，避免前端拿到登录页 HTML 导致 JSON 解析失败
    if (request.nextUrl.pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "未登录" }, { status: 401 });
    }
    return NextResponse.redirect(new URL("/login", request.url));
  };

  const token = request.cookies.get("email-token")?.value;
  if (!token) {
    return unauthorized(request);
  }

  try {
    const secret = new TextEncoder().encode(JWT_SECRET);
    await jwtVerify(token, secret);
    return NextResponse.next();
  } catch {
    return unauthorized(request);
  }
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|logo.jpg|.*\\.png$|.*\\.svg$).*)"],
};
