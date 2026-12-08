<script setup lang="ts">
function approveDesign() {
  console.log("Preview Mode: approve design");
}

const isDesignPreview = useRuntimeConfig().public.isDesignPreview;
const dialog = ref<HTMLDialogElement | null>(null);
const feedback = ref("");
const sending = ref(false);
const error = ref("");
const needsSignIn = ref(false);
const message = ref("");
let poll: ReturnType<typeof setInterval> | undefined;

function stopPolling() {
  clearInterval(poll);
  poll = undefined;
}

function updateStatus(state: string) {
  if (state === "received") {
    message.value = "Feedback received.";
    poll ??= setInterval(() => void checkStatus(), 10000);
  } else if (state === "manual_review") {
    message.value = "Feedback received. Developer review is needed.";
    stopPolling();
  } else if (state === "available" && poll) {
    message.value = "Your changes are ready. Open the latest preview from your email.";
    stopPolling();
  }
}

async function checkStatus() {
  try {
    const { state } = await $fetch("/api/agent/preview-feedback", {
      method: "POST",
      body: {},
    });
    updateStatus(state);
  } catch {
    // The preview remains available if its feedback status cannot be fetched.
  }
}

function openFeedback() {
  error.value = "";
  needsSignIn.value = false;
  dialog.value?.showModal();
}

async function sendFeedback() {
  const text = feedback.value.trim();
  if (!text || sending.value) return;
  error.value = "";
  needsSignIn.value = false;
  sending.value = true;
  try {
    const { state } = await $fetch("/api/agent/preview-feedback", {
      method: "POST",
      body: { feedback: text },
    });
    updateStatus(state);
    feedback.value = "";
    dialog.value?.close();
  } catch (failure) {
    const response = failure as {
      statusCode?: number;
      data?: { statusMessage?: string };
    };
    needsSignIn.value = response.statusCode === 401;
    error.value = needsSignIn.value
      ? "Sign in with your artist account, then try again."
      : (response.data?.statusMessage ??
        "Could not send feedback. Please retry.");
  } finally {
    sending.value = false;
  }
}

onMounted(() => {
  if (isDesignPreview) void checkStatus();
});
onUnmounted(stopPolling);
</script>

<template>
  <aside class="preview-banner" aria-label="Design preview">
    <strong>Preview Mode</strong>
    <div class="preview-actions">
      <button type="button" @click="approveDesign">approve design</button>
      <button v-if="isDesignPreview && !message" type="button" @click="openFeedback">
        This doesn’t look right
      </button>
    </div>
    <p v-if="message" role="status" class="feedback-status">{{ message }}</p>
    <dialog
      v-if="isDesignPreview"
      ref="dialog"
      class="feedback-dialog"
      aria-labelledby="feedback-title"
      @cancel="sending && $event.preventDefault()"
    >
      <form class="feedback-form" @submit.prevent="sendFeedback">
        <h2 id="feedback-title">This doesn’t look right</h2>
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
          <button type="submit" :disabled="sending || !feedback.trim()">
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
