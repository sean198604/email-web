import { NextResponse } from "next/server";
import { clearAuthCookie } from "@/lib/auth";

export async function POST() {
  await clearAuthCookie();

  // 接了统一登录后，只清本站 cookie 会被网关立刻重新认证回来，等于退不出去。
  // SSO 的登出接口是 POST /logout（GET 会 404），所以这里把地址交给前端，
  // 由前端用整页表单 POST 过去：同站点请求会带上 Lax cookie，登出才真正生效。
  const ssoBase = (process.env.SSO_BASE_URL || "https://sso.seans.cc.cd").replace(/\/+$/, "");
  const ssoLogout = process.env.SSO_HEADER_SECRET ? `${ssoBase}/logout` : null;

  return NextResponse.json({ success: true, ssoLogout });
}
