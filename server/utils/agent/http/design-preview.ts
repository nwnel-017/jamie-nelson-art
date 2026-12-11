import { setHeader, type H3Event } from "h3";
import { requireAdmin } from "@server/utils/auth/requireAdmin";

export async function requireDesignPreview(event: H3Event) {
  setHeader(event, "cache-control", "no-store");
  const runtime = useRuntimeConfig(event);
  const designId = process.env.VERCEL_GIT_COMMIT_REF?.match(
    /^agent\/design-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  )?.[1];
  if (
    !runtime.public.isVercelPreview ||
    !runtime.public.admin ||
    process.env.VERCEL_ENV !== "preview" ||
    !designId
  ) {
    throw createError({
      statusCode: 404,
      statusMessage: "Design preview not found.",
    });
  }
  const artist = await requireAdmin(event);
  return { designId, artist, runtime };
}
