<template>
  <AlertDialog :open="store.sessionExpired" @update:open="() => {}">
    <AlertDialogContent @escape-key-down.prevent>
      <AlertDialogHeader>
        <AlertDialogTitle class="flex items-center gap-2">
          <ShieldAlert class="h-5 w-5 text-destructive" />
          Session expired
        </AlertDialogTitle>
        <AlertDialogDescription>
          <template v-if="store.selectedProfileUsesSso">
            Your AWS SSO session for profile
            <code class="font-mono font-semibold">{{ store.selectedProfile }}</code>
            has expired. Sign in again to continue. Your open tabs will be kept.
          </template>
          <template v-else>
            The AWS credentials for profile
            <code class="font-mono font-semibold">{{ store.selectedProfile }}</code>
            are no longer valid. Refresh them (e.g. in <code class="font-mono">~/.aws/credentials</code>),
            then retry.
          </template>
        </AlertDialogDescription>
      </AlertDialogHeader>

      <p v-if="store.authPhase === 'sso'" class="text-sm text-muted-foreground">
        Complete the sign-in in your browser…
      </p>

      <div
        v-if="store.reauthError"
        class="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
      >
        {{ store.reauthError }}
      </div>

      <AlertDialogFooter>
        <Button v-if="store.authPhase === 'sso'" variant="ghost" @click="store.cancelSsoLogin()">
          Cancel
        </Button>
        <Button v-else variant="outline" :disabled="store.reauthenticating" @click="store.logout()">
          <LogOut class="mr-2 h-4 w-4" />
          Sign out
        </Button>
        <Button :disabled="store.reauthenticating" @click="store.reauthenticate()">
          <Loader2 v-if="store.reauthenticating" class="mr-2 h-4 w-4 animate-spin" />
          <LogIn v-else class="mr-2 h-4 w-4" />
          {{ actionLabel }}
        </Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useEventListener, useIntervalFn } from "@vueuse/core";
import { Loader2, LogIn, LogOut, ShieldAlert } from "lucide-vue-next";
import { useChamberStore } from "@/stores/chamber";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

/** Background token check cadence. */
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
/** Minimum gap between focus-triggered checks. */
const FOCUS_THROTTLE_MS = 60 * 1000;

const store = useChamberStore();

const actionLabel = computed(() => {
  switch (store.authPhase) {
    case "sso":
      return "Waiting for browser…";
    case "checking":
      return "Checking…";
    case "connecting":
      return "Reloading…";
    default:
      return store.selectedProfileUsesSso ? "Sign in again" : "Retry";
  }
});

let lastCheck = Date.now();

function check() {
  lastCheck = Date.now();
  void store.verifySession();
}

useIntervalFn(check, CHECK_INTERVAL_MS);

useEventListener(window, "focus", () => {
  if (Date.now() - lastCheck >= FOCUS_THROTTLE_MS) check();
});
</script>
