<template>
  <Dialog :open="open" @update:open="$emit('update:open', $event)">
    <DialogContent :class="isEdit ? 'sm:max-w-md' : 'sm:max-w-2xl'">
      <DialogHeader>
        <DialogTitle>{{ isEdit ? "Edit Secret" : "New Secrets" }}</DialogTitle>
        <DialogDescription>
          {{ isEdit ? `Updating value for "${initialKey}"` : `Add secrets to service "${serviceName}"` }}
        </DialogDescription>
      </DialogHeader>

      <!-- Edit one value -->
      <div v-if="isEdit" class="space-y-4 py-2">
        <div class="space-y-2">
          <Label for="key">Key</Label>
          <Input id="key" :model-value="initialKey" disabled class="font-mono" />
        </div>
        <div class="space-y-2">
          <div class="flex items-center justify-between">
            <Label for="value">Value</Label>
            <Button variant="ghost" size="icon-sm" :title="revealTitle" @click="reveal = !reveal">
              <EyeOff v-if="reveal" />
              <Eye v-else />
            </Button>
          </div>
          <SecretValueInput
            id="value"
            v-model="rows[0].value"
            :reveal="reveal"
            placeholder="secret value"
            @keydown.enter="onEnter"
            @paste="onPasteValue($event, rows[0])"
          />
        </div>
      </div>

      <!-- Add one or more -->
      <div v-else class="min-w-0 space-y-2 py-2">
        <div class="secret-row items-center">
          <Label>Key</Label>
          <div class="flex items-center justify-between">
            <Label>Value</Label>
            <Button variant="ghost" size="icon-sm" :title="revealTitle" @click="reveal = !reveal">
              <EyeOff v-if="reveal" />
              <Eye v-else />
            </Button>
          </div>
        </div>

        <!-- The padding leaves room for the focus ring, which the scroll box would clip. -->
        <div ref="list" class="-mx-1 max-h-[max(6rem,calc(100vh-25rem))] space-y-2 overflow-y-auto p-1">
          <div v-for="(row, i) in rows" :key="row.id">
            <div class="secret-row items-start">
              <Input
                v-model="row.key"
                data-key
                placeholder="MY_SECRET_KEY"
                :aria-label="`Key ${i + 1}`"
                :disabled="saving"
                class="font-mono"
                @keydown.enter="onEnter"
                @paste="onPaste($event, row, 'key')"
              />
              <SecretValueInput
                v-model="row.value"
                :reveal="reveal"
                placeholder="secret value"
                :aria-label="`Value ${i + 1}`"
                :disabled="saving"
                @keydown.enter="onEnter"
                @paste="onPaste($event, row, 'value')"
              />
              <Button
                variant="ghost"
                size="icon-sm"
                class="mt-1"
                :class="rows.length === 1 && 'invisible'"
                :title="`Remove ${row.key || `row ${i + 1}`}`"
                :disabled="saving"
                @click="removeRow(i)"
              >
                <X />
              </Button>
            </div>
            <p
              v-if="notes[i]"
              class="mt-1 text-xs"
              :class="notes[i]!.blocking ? 'text-destructive' : 'text-muted-foreground'"
            >
              {{ notes[i]!.text }}
            </p>
          </div>
        </div>

        <Button variant="outline" size="sm" :disabled="saving" @click="addRow">
          <Plus class="mr-1 h-4 w-4" />
          Add another
        </Button>

        <p class="pt-1 text-xs text-muted-foreground">
          Tip: paste <code class="font-mono">KEY=VALUE</code> lines (e.g. from a
          <code class="font-mono">.env</code> file) into any field to fill in the rows.
        </p>
        <p v-if="failure" role="alert" class="break-words text-sm text-destructive">{{ failure }}</p>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="$emit('update:open', false)">Cancel</Button>
        <Button :disabled="!canSubmit" @click="submit">
          <Loader2 v-if="saving" class="mr-2 h-4 w-4 animate-spin" />
          {{ submitLabel }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { Eye, EyeOff, Loader2, Plus, X } from "lucide-vue-next";
import { useChamberStore } from "@/stores/chamber";
import { parseEnvText } from "@/lib/dotenv";
import SecretValueInput from "@/components/SecretValueInput.vue";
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

interface Row {
  id: number;
  key: string;
  value: string;
}

// The parent mounts a fresh dialog every time it opens, so this is the initial state.
let nextId = 0;
const newRow = (key = "", value = ""): Row => ({ id: nextId++, key, value });
const rows = ref<Row[]>([newRow(props.initialKey, props.initialValue)]);
const list = ref<HTMLElement>();
const reveal = ref(false);
const saving = ref(false);
const progress = ref(0);
const failure = ref("");

const revealTitle = computed(() => (reveal.value ? "Hide values" : "Show values"));
const isBlank = (row: Row) => !row.key.trim() && !row.value;

// chamber export upper-cases keys, so keys differing only in case would collide.
const norm = (key: string) => key.trim().toUpperCase();
const existingKeys = computed(
  () => new Set((store.tabs.find((t) => t.id === props.tabId)?.secrets ?? []).map((s) => norm(s.key))),
);

/** What to say under each row. A blocking note has to be resolved before adding. */
const notes = computed(() => {
  const seen = new Set<string>();
  return rows.value.map((row): { text: string; blocking: boolean } | null => {
    if (isBlank(row)) return null;
    const key = norm(row.key);
    if (!key) return { text: "Key is missing", blocking: true };
    if (!/^[\w.-]+$/.test(key)) return { text: "Use only letters, digits, _ - and . in the key", blocking: true };
    if (seen.has(key)) return { text: "This key is already in the list above", blocking: true };
    seen.add(key);
    // Parameter Store rejects empty values.
    if (!row.value) return { text: "No value, will be skipped", blocking: false };
    return existingKeys.value.has(key) ? { text: "Already exists, will be overwritten", blocking: false } : null;
  });
});

const entries = computed(() => rows.value.filter((r) => r.key.trim() && r.value));
const canSubmit = computed(
  () => !saving.value && entries.value.length > 0 && (isEdit || !notes.value.some((n) => n?.blocking)),
);
const submitLabel = computed(() => {
  if (isEdit) return "Save";
  const total = entries.value.length;
  if (!saving.value) return total > 1 ? `Add ${total}` : "Add";
  return progress.value < total ? `Adding ${progress.value + 1}/${total}…` : "Verifying…";
});

async function focusKey(index: number) {
  await nextTick();
  list.value?.querySelectorAll<HTMLInputElement>("[data-key]")[index]?.focus();
}

function addRow() {
  rows.value.push(newRow());
  focusKey(rows.value.length - 1);
}

function removeRow(index: number) {
  rows.value.splice(index, 1);
  focusKey(Math.min(index, rows.value.length - 1));
}

function onPaste(ev: ClipboardEvent, row: Row, field: "key" | "value") {
  const parsed = parseEnvText(ev.clipboardData?.getData("text/plain") ?? "") ?? [];
  // In the value field a single line is a literal value (it may contain "=").
  if (!parsed.length || (parsed.length === 1 && field === "value")) {
    if (field === "value") onPasteValue(ev, row);
    return;
  }
  ev.preventDefault();
  const added: Row[] = [];
  for (const { key, value } of parsed) {
    const same = rows.value.find((r) => norm(r.key) === norm(key));
    if (same) same.value = value;
    else added.push(newRow(key, value));
  }
  // The new rows go below the one being edited, or take its place when it is blank.
  const at = rows.value.indexOf(row);
  if (isBlank(row) && (added.length || rows.value.length > 1)) rows.value.splice(at, 1, ...added);
  else rows.value.splice(at + 1, 0, ...added);
}

/** Keeps the line breaks that an <input> would drop from a pasted multi-line value. */
function onPasteValue(ev: ClipboardEvent, row: Row) {
  const field = ev.target as HTMLInputElement | HTMLTextAreaElement;
  if (field.tagName !== "INPUT") return;
  const text = (ev.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim().includes("\n")) return;
  ev.preventDefault();
  row.value = row.value.slice(0, field.selectionStart ?? 0) + text + row.value.slice(field.selectionEnd ?? 0);
}

/** Enter submits, except in a multi-line value, where it is a line break. */
function onEnter(ev: KeyboardEvent) {
  if (ev.isComposing || (ev.target as HTMLElement).tagName === "TEXTAREA") return;
  ev.preventDefault();
  submit();
}

async function submit() {
  if (!canSubmit.value) return;
  saving.value = true;
  try {
    await (isEdit ? saveEdit() : saveNew());
  } finally {
    saving.value = false;
  }
}

async function saveEdit() {
  try {
    await store.writeSecret(props.tabId, props.initialKey!, rows.value[0].value);
    emit("saved");
  } catch (e) {
    emit("error", String(e));
  }
  emit("update:open", false);
}

async function saveNew() {
  failure.value = "";
  progress.value = 0;
  const batch = entries.value.map((r) => ({ key: r.key.trim(), value: r.value }));
  const { written, failed, warning } = await store.writeSecrets(
    props.tabId,
    batch,
    (done) => (progress.value = done),
  );
  const summary = `${written.length} secret${written.length === 1 ? "" : "s"} added`;
  if (written.length === batch.length) {
    if (warning) emit("error", `${summary}. ${warning}`);
    else emit("saved", summary);
    emit("update:open", false);
    return;
  }
  // Keep what was not written, so that nobody has to type it again.
  const done = new Set(written);
  rows.value = rows.value.filter((r) => !done.has(r.key.trim()));
  const parts = [`Added ${written.length} of ${batch.length} secrets.`];
  if (failed.length) parts.push(`Failed: ${failed.map((f) => f.key).join(", ")} (${failed[0].error})`);
  const skipped = batch.length - written.length - failed.length;
  if (skipped) parts.push(`${skipped} not attempted.`);
  if (warning) parts.push(warning);
  failure.value = parts.join(" ");
}
</script>

<style scoped>
.secret-row {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 2rem;
  gap: 0.5rem;
}
</style>
