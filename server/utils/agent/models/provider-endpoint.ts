export function providerEndpoint(baseUrl: string | undefined, path: "chat/completions" | "responses") {
  if (!baseUrl?.trim()) return;
  try {
    const url = new URL(baseUrl.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return;
    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname.replace(/\/$/, "")}/${path}`;
    return url;
  } catch {
    return;
  }
}

export function matchesResponseModel(model: string, returned: unknown) {
  return returned === model || (typeof returned === "string" &&
    returned.startsWith(`${model}-`) && /^\d{4}-\d{2}-\d{2}$/.test(returned.slice(model.length + 1)));
}
