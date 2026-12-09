import type { Route } from "./+types/auth-sso";
import { beginSsoLogin } from "~/server/auth.server";
import { getEnvironment } from "~/server/env.server";

export function loader({ request }: Route.LoaderArgs) {
  return beginSsoLogin(request, getEnvironment());
}
