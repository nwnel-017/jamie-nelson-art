import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { canUseLocalCanvaAccess } from "../../../server/utils/agent/canva/local-access";

const config = {
  canvaAllowedUserIds: "",
  canvaAllowUnlistedLocalUsers: true,
  aiProvider: "test",
  public: { supabaseUrl: "http://127.0.0.1:54321" },
};

describe("local Canva access", () => {
  test.each(["127.0.0.1", "localhost", "[::1]"])(
    "allows opted-in test access with local Supabase at %s",
    (host) => {
      assert.equal(
        canUseLocalCanvaAccess(
          { ...config, public: { supabaseUrl: `http://${host}:54321` } },
          "development",
        ),
        true,
      );
    },
  );
  test("allows the unconfigured user ID placeholder in development", () => {
    assert.equal(
      canUseLocalCanvaAccess(
        { ...config, canvaAllowedUserIds: "REPLACE_WITH_YOUR_CANVA_USER_ID" },
        "development",
      ),
      true,
    );
  });
  test("rejects local test access in production", () => {
    assert.equal(canUseLocalCanvaAccess(config, "production"), false);
  });
  test.each([
    {
      name: "remote Supabase",
      values: { public: { supabaseUrl: "https://project.supabase.co" } },
    },
    {
      name: "a live model provider",
      values: { aiProvider: "chat-completions" },
    },
    { name: "missing opt-in", values: { canvaAllowUnlistedLocalUsers: false } },
    {
      name: "an explicit user allowlist",
      values: { canvaAllowedUserIds: "owner" },
    },
  ])("rejects local test access with $name", ({ values }) => {
    assert.equal(
      canUseLocalCanvaAccess({ ...config, ...values }, "development"),
      false,
    );
  });
});
