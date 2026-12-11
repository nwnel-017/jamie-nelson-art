<script setup lang="ts">
function approveDesign() {
  console.log("Preview Mode: approve design");
}

const isDesignPreview = useRuntimeConfig().public.isDesignPreview;
const dialog = ref<HTMLDialogElement | null>(null);
const feedback = ref("");
const action = ref<"feedback" | "discard">("feedback");
const discardStates = [
  "available",
  "stale",
  "busy",
  "unavailable",
  "discarded",
] as const;
const discardStatus = ref<(typeof discardStates)[number] | "sign_in">(
  "unavailable",
);
const latestPreviewUrl = ref<string>();
const sending = ref(false);
const error = ref("");
const needsSignIn = ref(false);
const message = ref("");

async function refreshDiscardStatus() {
  try {
    const status = await $fetch<unknown>("/api/agent/preview-discard");
    if (discardStatus.value === "discarded") return;

    discardStatus.value = "unavailable";
    latestPreviewUrl.value = undefined;
    if (!status || typeof status !== "object" || !("state" in status)) return;

    const state = discardStates.find((value) => value === status.state);
    if (!state) return;
    discardStatus.value = state;
    if (
      state === "stale" &&
      "latestUrl" in status &&
      typeof status.latestUrl === "string" &&
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(status.latestUrl)
    ) {
      latestPreviewUrl.value = status.latestUrl;
    }
  } catch (failure) {
    if (discardStatus.value === "discarded") return;
    discardStatus.value =
      (failure as { statusCode?: number }).statusCode === 401
        ? "sign_in"
        : "unavailable";
  }
}

onMounted(() => {
  if (isDesignPreview) void refreshDiscardStatus();
});

function openDialog(nextAction: typeof action.value) {
  action.value = nextAction;
  error.value = "";
  needsSignIn.value = false;
  dialog.value?.showModal();
}

async function submit() {
  const discarding = action.value === "discard";
  const text = feedback.value.trim();
  if (sending.value || (!discarding && !text)) return;

  error.value = "";
  needsSignIn.value = false;
  sending.value = true;
  try {
    if (discarding) {
      await $fetch("/api/agent/preview-discard", { method: "POST", body: {} });
      discardStatus.value = "discarded";
      message.value = "Design discarded.";
    } else {
      const { state } = await $fetch("/api/agent/preview-feedback", {
        method: "POST",
        body: { feedback: text },
      });
      message.value =
        state === "manual_review"
          ? "Feedback received. Developer review is needed."
          : "Feedback received. We’ll email you when your changes are ready.";
      feedback.value = "";
      void refreshDiscardStatus();
    }
    dialog.value?.close();
  } catch (failure) {
    const response = failure as {
      statusCode?: number;
      data?: { statusMessage?: string; data?: { code?: string } };
    };
    if (response.data?.data?.code === "DISCARD_NEEDS_REVIEW") {
      discardStatus.value = "discarded";
      message.value = "Design discarded. The developer will finish cleanup.";
      dialog.value?.close();
      return;
    }
    if (discarding && response.statusCode === 409) void refreshDiscardStatus();
    needsSignIn.value = response.statusCode === 401;
    error.value = needsSignIn.value
      ? "Sign in with your artist account, then try again."
      : (response.data?.statusMessage ??
        (discarding
          ? "Could not discard this design. Please try again."
          : "Could not send feedback. Please retry."));
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <aside class="preview-banner" aria-label="Design preview">
    <strong>Preview Mode</strong>
    <div v-if="discardStatus !== 'discarded'" class="preview-actions">
      <button type="button" @click="approveDesign">approve design</button>
      <template v-if="isDesignPreview">
        <button v-if="!message" type="button" @click="openDialog('feedback')">
          Request changes
        </button>
        <button
          v-if="discardStatus === 'available'"
          type="button"
          @click="openDialog('discard')"
        >
          Discard Design
        </button>
        <NuxtLink
          v-else-if="discardStatus === 'sign_in'"
          to="/admin/login"
          target="_blank"
          rel="noopener"
        >
          Sign in to manage this design
        </NuxtLink>
      </template>
    </div>
    <p v-if="message" role="status" class="feedback-status">{{ message }}</p>
    <p v-else-if="discardStatus === 'stale'" class="feedback-status">
      <NuxtLink v-if="latestPreviewUrl" :to="latestPreviewUrl" external
        >Open the latest preview</NuxtLink
      >
      <template v-else
        >Open the latest preview from your email to discard this
        design.</template
      >
    </p>
    <p v-else-if="discardStatus === 'busy'" class="feedback-status">
      A revision is in progress. You can discard the design when it finishes.
    </p>
    <p v-else-if="discardStatus === 'discarded'" class="feedback-status">
      Design discarded.
    </p>
    <dialog
      v-if="isDesignPreview"
      ref="dialog"
      class="feedback-dialog"
      aria-labelledby="feedback-title"
      @cancel="sending && $event.preventDefault()"
    >
      <form class="feedback-form" @submit.prevent="submit">
        <h2 id="feedback-title">
          {{
            action === "discard" ? "Discard this design?" : "Request changes"
          }}
        </h2>
        <p v-if="action === 'discard'">
          Work on this design will stop. You can still open the original design
          in Canva.
        </p>
        <template v-else>
          <label for="preview-feedback"
            >What looks wrong or needs to change?</label
          >
          <textarea
            id="preview-feedback"
            v-model="feedback"
            rows="5"
            maxlength="4000"
            required
            :disabled="sending"
          />
        </template>
        <p v-if="error" role="alert">{{ error }}</p>
        <NuxtLink
          v-if="needsSignIn"
          to="/admin/login"
          target="_blank"
          rel="noopener"
          >Sign in</NuxtLink
        >
        <div class="preview-actions">
          <button type="button" :disabled="sending" @click="dialog?.close()">
            Cancel
          </button>
          <button v-if="action === 'discard'" type="submit" :disabled="sending">
            {{ sending ? "Discarding…" : "Discard Design" }}
          </button>
          <button v-else type="submit" :disabled="sending || !feedback.trim()">
            {{ sending ? "Sending…" : "Send feedback" }}
          </button>
        </div>
      </form>
    </dialog>
  </aside>
</template>

<style scoped>
.preview-banner {
  position: fixed;
  right: 1rem;
  bottom: 1rem;
  z-index: 2147483647;
  max-width: calc(100vw - 2rem);
  padding: 1rem;
  border: 1px solid var(--theme-grey);
  border-radius: 8px;
  background: white;
  color: var(--text-color);
  box-shadow: 0 4px 20px rgb(0 0 0 / 15%);
}

.preview-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.5rem;
}

.preview-actions button {
  padding: 0.5rem 0.75rem;
  border: 1px solid currentColor;
  border-radius: 4px;
  background: white;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.preview-actions button:hover {
  background: var(--theme-off-white);
}

.preview-actions button:disabled {
  cursor: default;
  opacity: 0.55;
}

.feedback-status {
  margin: 0.75rem 0 0;
}

.feedback-dialog {
  width: min(30rem, calc(100vw - 2rem));
  box-sizing: border-box;
  padding: 1.25rem;
  border: 1px solid var(--theme-grey);
  border-radius: 8px;
  color: var(--text-color);
  background: white;
}

.feedback-dialog::backdrop {
  background: rgb(0 0 0 / 45%);
}

.feedback-form {
  display: grid;
  gap: 0.75rem;
}

.feedback-form h2,
.feedback-form p {
  margin: 0;
}

.feedback-form textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 0.5rem;
  font: inherit;
}
</style>
