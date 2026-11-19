<template>
  <Dialog :open="open" @update:open="$emit('update:open', $event)">
    <DialogContent :class="bulkMode ? 'sm:max-w-xl' : 'sm:max-w-md'">
      <DialogHeader>
        <DialogTitle>
          {{ isEdit ? "Edit Secret" : bulkMode ? "New Secrets" : "New Secret" }}
        </DialogTitle>
        <DialogDescription>
          {{
            isEdit
              ? `Updating value for "${initialKey}"`
              : bulkMode
                ? `Add ${validEntries.length} secret${validEntries.length === 1 ? "" : "s"} to service "${serviceName}"`
                : `Add a new secret to service "${serviceName}"`
          }}
        </DialogDescription>
      </DialogHeader>

      <!-- Bulk preview (after pasting multiple KEY=VALUE lines) -->
      <div v-if="bulkMode" class="space-y-2 py-2">
        <div class="flex items-center justify-between">
          <Label>Pasted secrets</Label>
          <div class="flex items-center gap-1">
            <Button variant="ghost" size="icon-sm" :title="showValue ? 'Hide values' : 'Show values'"
              @click="showValue = !showValue">
              <EyeOff v-if="showValue" />
              <Eye v-else />
            </Button>
            <Button variant="ghost" size="sm" :disabled="saving" @click="clearBulk">Clear</Button>
          </div>
        </div>

        <div class="max-h-72 divide-y overflow-y-auto rounded-md border">
          <div v-for="(entry, i) in bulkEntries" :key="entry.key"
            class="flex items-center gap-2 px-3 py-1.5 text-sm" :class="entryIssue(entry) && 'opacity-60'">
            <span class="w-2/5 shrink-0 truncate font-mono" :title="entry.key">{{ entry.key }}</span>
            <span class="min-w-0 flex-1 truncate font-mono text-muted-foreground" :title="showValue ? entry.value : ''">
              {{ entry.value === "" ? "(empty)" : showValue ? entry.value : "••••••••" }}
            </span>
            <Badge v-if="entryIssue(entry)" variant="destructive">{{ entryIssue(entry) }}</Badge>
            <Badge v-else-if="existingKeys.has(entry.key.toUpperCase())" variant="secondary">overwrite</Badge>
            <button type="button" class="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              :disabled="saving" title="Remove" @click="bulkEntries.splice(i, 1)">
              <X class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      <!-- Single secret -->
      <div v-else class="space-y-4 py-2">
        <div class="space-y-2">
          <Label for="key">Key</Label>
          <Input
            id="key"
            v-model="form.key"
            placeholder="MY_SECRET_KEY"
            :disabled="isEdit"
            class="font-mono"
            @keydown.enter="submit"
            @paste="onPaste($event, 'key')"
          />
        </div>

        <div class="space-y-2">
          <Label for="value">Value</Label>
          <div class="relative">
            <Input
              id="value"
              v-model="form.value"
              :type="showValue ? 'text' : 'password'"
              placeholder="secret value"
              class="font-mono pr-10"
              @keydown.enter="submit"
              @paste="onPaste($event, 'value')"
            />
            <button
              type="button"
              class="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              @click="showValue = !showValue"
            >
              <Eye v-if="!showValue" class="h-4 w-4" />
              <EyeOff v-else class="h-4 w-4" />
            </button>
          </div>
        </div>

        <p v-if="!isEdit" class="text-xs text-muted-foreground">
          Tip: paste multiple <code class="font-mono">KEY=VALUE</code> lines (e.g. from a
          <code class="font-mono">.env</code> file) to add them all at once.
        </p>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="$emit('update:open', false)"
          >Cancel</Button
        >
        <Button v-if="bulkMode" :disabled="!validEntries.length || saving" @click="submitBulk">
          <Loader2 v-if="saving" class="mr-2 h-4 w-4 animate-spin" />
          {{
            saving
              ? progress < validEntries.length
                ? `Adding ${progress + 1}/${validEntries.length}…`
                : "Verifying…"
              : `Add ${validEntries.length}`
          }}
        </Button>
        <Button v-else :disabled="!form.key || !form.value || saving" @click="submit">
          <Loader2 v-if="saving" class="mr-2 h-4 w-4 animate-spin" />
          {{ isEdit ? "Save" : "Add" }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Eye, EyeOff, Loader2, X } from "lucide-vue-next";
import { useChamberStore } from "@/stores/chamber";
import { parseEnvText, type EnvEntry } from "@/lib/dotenv";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const props = defineProps<{
  open: boolean;
  tabId: string;
  serviceName: string;
  initialKey?: string;
  initialValue?: string;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  saved: [message?: string];
  error: [message: string];
}>();

const store = useChamberStore();
const isEdit = !!props.initialKey;
const showValue = ref(false);
const saving = ref(false);
const progress = ref(0);
const bulkEntries = ref<EnvEntry[]>([]);
const bulkMode = computed(() => bulkEntries.value.length > 0);

const form = ref({
  key: props.initialKey ?? "",
  value: props.initialValue ?? "",
});

const existingKeys = computed(
  () =>
    new Set(
      (store.tabs.find((t) => t.id === props.tabId)?.secrets ?? []).map((s) =>
        s.key.toUpperCase(),
      ),
    ),
);

/** Parameter Store rejects empty values, so those rows are shown but skipped. */
function entryIssue(entry: EnvEntry): string | null {
  return entry.value === "" ? "empty" : null;
}

const validEntries = computed(() => bulkEntries.value.filter((e) => !entryIssue(e)));

watch(
  () => props.open,
  (val) => {
    if (val) {
      form.value = {
        key: props.initialKey ?? "",
        value: props.initialValue ?? "",
      };
      showValue.value = false;
      bulkEntries.value = [];
      progress.value = 0;
    }
  },
);

function onPaste(ev: ClipboardEvent, field: "key" | "value") {
  if (isEdit) return;
  const text = ev.clipboardData?.getData("text/plain") ?? "";
  if (!text.includes("=")) return;
  const entries = parseEnvText(text);
  if (!entries?.length) return;

  if (entries.length === 1) {
    // A single KEY=VALUE pasted into the key field: split it into both fields.
    // In the value field a single line is treated as a literal value (may contain "=").
    if (field !== "key") return;
    ev.preventDefault();
    form.value = { key: entries[0].key, value: entries[0].value };
    return;
  }

  ev.preventDefault();
  // Keep anything already typed into the single form as the first entry.
  const seed: EnvEntry[] =
    form.value.key && form.value.value ? [{ key: form.value.key, value: form.value.value }] : [];
  const merged = new Map<string, string>();
  for (const e of [...seed, ...bulkEntries.value, ...entries]) merged.set(e.key, e.value);
  bulkEntries.value = Array.from(merged, ([key, value]) => ({ key, value }));
}

function clearBulk() {
  bulkEntries.value = [];
}

async function submit() {
  if (!form.value.key || !form.value.value) return;
  saving.value = true;
  try {
    await store.writeSecret(props.tabId, form.value.key, form.value.value);
    emit("saved");
    emit("update:open", false);
  } catch (e) {
    emit("error", String(e));
    emit("update:open", false);
  } finally {
    saving.value = false;
  }
}

async function submitBulk() {
  const entries = validEntries.value.map((e) => ({ key: e.key, value: e.value }));
  if (!entries.length) return;
  saving.value = true;
  progress.value = 0;
  try {
    const { written, failed, warning } = await store.writeSecrets(
      props.tabId,
      entries,
      (done) => (progress.value = done),
    );
    const skipped = entries.length - written.length - failed.length;
    if (!failed.length && !skipped && !warning) {
      emit("saved", `${written.length} secret${written.length === 1 ? "" : "s"} added`);
    } else {
      const parts = [`Added ${written.length} of ${entries.length} secrets.`];
      if (failed.length) {
        parts.push(`Failed: ${failed.map((f) => f.key).join(", ")} — ${failed[0].error}`);
      }
      if (skipped) parts.push(`${skipped} not attempted.`);
      if (warning) parts.push(warning);
      emit("error", parts.join(" "));
    }
    emit("update:open", false);
  } finally {
    saving.value = false;
  }
}
</script>
