<template>
  <textarea
    v-if="multiline"
    v-model="value"
    rows="3"
    autocomplete="off"
    autocorrect="off"
    autocapitalize="off"
    spellcheck="false"
    class="flex w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
    :class="!reveal && 'masked'"
  />
  <Input v-else v-model="value" :type="reveal ? 'text' : 'password'" class="font-mono" />
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { Input } from "@/components/ui/input";

defineProps<{ reveal: boolean }>();
const value = defineModel<string>({ required: true });

/** An <input> silently drops line breaks, so values such as PEM keys get a textarea. */
const multiline = ref(false);
watch(value, (v) => (multiline.value ||= v.includes("\n")), { immediate: true });
</script>

<style scoped>
.masked {
  -webkit-text-security: disc;
}
</style>
