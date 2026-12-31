export type WorkbenchRoute =
  | { readonly page: "devices" }
  | { readonly page: "device"; readonly pluginId: string; readonly deviceId: string; readonly sessionId?: string }
  | { readonly page: "chat"; readonly pluginId: string; readonly deviceId: string; readonly sessionId?: string }
  | { readonly page: "logs" }
  | { readonly page: "history"; readonly sessionId?: string }
  | { readonly page: "skills" }
  | { readonly page: "reports"; readonly reportId?: string }
  | { readonly page: "settings" };

export function readHashOrSearchParam(
  name: string,
  location: Pick<Location, "hash" | "search"> | undefined = typeof window === "undefined" ? undefined : window.location,
): string | null {
  if (!location) return null;
  const queryStart = location.hash.indexOf("?");
  const hashQuery = queryStart === -1 ? "" : location.hash.slice(queryStart + 1);
  return new URLSearchParams(hashQuery).get(name) ?? new URLSearchParams(location.search).get(name);
}

export function parseHashRoute(hash: string): WorkbenchRoute {
  const cleaned = hash.replace(/^#/, "").trim();
  const [rawPath, rawQuery = ""] = cleaned.split("?");
  const params = new URLSearchParams(rawQuery);
  const segments = rawPath.split("/").filter(Boolean);

  if (segments[0] === "devices" && segments.length >= 3) {
    try {
      const sessionId = params.get("sessionId") ?? undefined;
      return {
        page: "device",
        pluginId: decodeURIComponent(segments[1]),
        deviceId: decodeURIComponent(segments[2]),
        ...(sessionId ? { sessionId } : {}),
      };
    } catch {
      return { page: "devices" };
    }
  }
  if (segments[0] === "chat" && segments.length >= 3) {
    try {
      const sessionId = params.get("sessionId") ?? undefined;
      return {
        page: "chat",
        pluginId: decodeURIComponent(segments[1]),
        deviceId: decodeURIComponent(segments[2]),
        ...(sessionId ? { sessionId } : {}),
      };
    } catch {
      return { page: "devices" };
    }
  }
  if (segments[0] === "logs") {
    return { page: "logs" };
  }
  if (segments[0] === "history" || segments[0] === "sessions") {
    return { page: "history", sessionId: params.get("sessionId") ?? undefined };
  }
  if (segments[0] === "skills") {
    return { page: "skills" };
  }
  if (segments[0] === "reports") {
    return { page: "reports", reportId: params.get("reportId") ?? undefined };
  }
  if (segments[0] === "settings") {
    return { page: "settings" };
  }
  return { page: "devices" };
}

export function formatHashRoute(route: WorkbenchRoute): string {
  switch (route.page) {
    case "devices":
      return "#/devices";
    case "device": {
      const base = `#/devices/${encodeURIComponent(route.pluginId)}/${encodeURIComponent(route.deviceId)}`;
      return route.sessionId ? `${base}?sessionId=${encodeURIComponent(route.sessionId)}` : base;
    }
    case "chat": {
      const base = `#/chat/${encodeURIComponent(route.pluginId)}/${encodeURIComponent(route.deviceId)}`;
      return route.sessionId ? `${base}?sessionId=${encodeURIComponent(route.sessionId)}` : base;
    }
    case "logs":
      return "#/logs";
    case "history":
      return route.sessionId ? `#/history?sessionId=${encodeURIComponent(route.sessionId)}` : "#/history";
    case "skills":
      return "#/skills";
    case "reports":
      return route.reportId ? `#/reports?reportId=${encodeURIComponent(route.reportId)}` : "#/reports";
    case "settings":
      return "#/settings";
  }
}

/** Build 2-segment OSP control route: /api/v1/devices/:pluginId/:deviceId/<suffix> */
export function buildDeviceApiPath(pluginId: string, deviceId: string, suffix = ""): string {
  const base = `/api/v1/devices/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}`;
  if (!suffix) return base;
  return `${base}${suffix.startsWith("/") ? suffix : `/${suffix}`}`;
}

/** Build 2-segment OSP tool route: /api/v1/devices/:pluginId/:deviceId/tools/:toolkitId/:toolName */
export function buildDeviceToolPath(pluginId: string, deviceId: string, toolkitId: string, toolName: string): string {
  return buildDeviceApiPath(
    pluginId,
    deviceId,
    `/tools/${encodeURIComponent(toolkitId)}/${encodeURIComponent(toolName)}`,
  );
}

/** Build 2-segment WebSocket stream URL: ws(s)://host/ws/stream/:pluginId/:deviceId */
export function buildStreamWsUrl(pluginId: string, deviceId: string, locationLike?: { protocol: string; host: string }): string {
  const loc = locationLike ?? window.location;
  const wsProto = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${loc.host}/ws/stream/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}`;
}

/** Build WebSocket URL for control events or chat session */
export function buildWsUrl(path: string, locationLike?: { protocol: string; host: string }): string {
  const loc = locationLike ?? window.location;
  const wsProto = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${loc.host}${path.startsWith("/") ? path : `/${path}`}`;
}
