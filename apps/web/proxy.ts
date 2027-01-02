import { MAX_MESSAGE_BODY_BYTES } from "@gond/shared";
import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";
import { apiUrl } from "@/lib/api-url";
import { isInternalApiPath } from "@/lib/internal-api";

const PUBLIC_PATH = /^\/(login|register|api|healthz)(\/|$)/;

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    if (isInternalApiPath(pathname)) return new NextResponse(null, { status: 404 });
    if (Number(request.headers.get("content-length")) > MAX_MESSAGE_BODY_BYTES) {
      return NextResponse.json({ error: "This upload is too large" }, { status: 413 });
    }
    return NextResponse.rewrite(new URL(`${pathname}${search}`, apiUrl()));
  }
  if (process.env.NODE_ENV === "development" && pathname === "/dev/animations") return NextResponse.next();
  if (PUBLIC_PATH.test(pathname) || getSessionCookie(request)) return NextResponse.next();
  const login = request.nextUrl.clone();
  login.pathname = "/login";
  login.search = "";
  login.searchParams.set("next", `${pathname}${search}`);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico|icon\\.png|fokus-icon\\.svg$|logo\\.png|logo-maskable\\.png|apple-touch-icon\\.png|notification-badge\\.png|opengraph-image\\.png|manifest\\.webmanifest|sw\\.js|robots\\.txt|forecast-[a-z]+\\.webp$).*)"],
};
