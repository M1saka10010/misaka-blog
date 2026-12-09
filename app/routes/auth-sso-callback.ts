import type { Route } from "./+types/auth-sso-callback";
import { finishSsoLogin } from "~/server/auth.server";
import { getEnvironment } from "~/server/env.server";

export function loader({ request }: Route.LoaderArgs) {
  return finishSsoLogin(request, getEnvironment());
}
