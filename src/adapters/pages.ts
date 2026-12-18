import { fetchRelay } from "../index";
import type { Env } from "../types";

// Only HTTP events are supported in Pages advanced mode. Maintenance runs
// through the authenticated cleanup route, called by an external scheduler.
export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return fetchRelay(request, env);
  },
};
