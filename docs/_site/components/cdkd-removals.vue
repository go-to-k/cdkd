<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { filterRemovals, removalRows, type Removal } from '../removals.js';

const rows = shallowRef<Removal[]>([]);
const lookup = ref<HTMLElement>();
const failed = ref(false);
const query = ref('');
const outcome = ref('');
const pageSize = 20;
const limit = ref(pageSize);
const measured = computed(() => rows.value.filter((row) => row.measurement).length);
const matches = computed(() => filterRemovals(rows.value, query.value, outcome.value));
watch([query, outcome], () => {
  limit.value = pageSize;
});

async function showMore() {
  const firstNew = limit.value;
  limit.value += pageSize;
  await nextTick();
  lookup.value?.querySelectorAll('summary')[firstNew]?.focus();
}

function safeUrl(evidence: string) {
  return /^#\d+$/.test(evidence)
    ? `https://github.com/go-to-k/cdkd/issues/${evidence.slice(1)}`
    : undefined;
}

onMounted(async () => {
  // The island registry is shared with the home page. Only this page should
  // fetch the ledger. Vite fingerprints the JSON alongside the page assets.
  try {
    const response = await fetch(
      new URL('../../_generated/property-removals.json', import.meta.url),
    );
    if (!response.ok) throw new Error(response.statusText);
    rows.value = removalRows(await response.json());
    query.value = new URLSearchParams(window.location.search).get('q') ?? '';
  } catch {
    failed.value = true;
  }
});
</script>

<template>
  <section ref="lookup" aria-label="Cloud Control property lookup" class="removals">
    <p v-if="failed" role="alert"
    >Could not load the reference. Reload the page or use the JSON link below.</p>
    <p v-else-if="rows.length === 0"
    >Use the JSON link below if the interactive reference does not load.</p>
    <template v-else>
      <div class="filters">
        <label>
          Resource type or property
          <input v-model="query" placeholder="e.g. RestApi Description" type="search">
        </label>
        <label>
          Result
          <select v-model="outcome">
            <option value="">All results</option>
            <option>Reset</option>
            <option>Keep</option>
            <option>Refuse</option>
            <option>Unmeasured</option>
          </select>
        </label>
      </div>
      <div class="stats" role="status">
        <strong
        >{{ matches.length.toLocaleString('en-US') }} {{ matches.length === 1 ? 'match' : 'matches' }}</strong>
        <span
        >{{ measured.toLocaleString('en-US') }} measured · {{ (rows.length - measured).toLocaleString('en-US') }} unmeasured overall</span>
      </div>
      <p v-if="!matches.length">
        No matching entries. Try a shorter CloudFormation name or clear the result filter.
        Properties outside this reference have no verdict here.
      </p>
      <details v-for="row in matches.slice(0, limit)" :key="row.key">
        <summary>
          <span class="identity">
            <span>{{ row.type }}</span>
            <strong>{{ row.property }}</strong>
          </span>
          <span class="outcome" :data-result="row.outcome"
          >{{ row.outcome }}{{ row.conditional ? ' if…' : '' }}</span>
        </summary>
        <div class="explanation">
          <template v-if="row.measurement">
            <strong v-if="row.measurement.verdict === 'reset'"
            >The cdkd update clears the setting or restores a default. Check the evidence for the CloudFormation outcome.</strong>
            <strong v-else-if="row.measurement.verdict === 'kept-cfn-parity'"
            >Both updates keep the old value in AWS.</strong>
            <strong v-else-if="row.measurement.verdict === 'refuse-cc-cannot'"
            >CloudFormation accepts this removal. cdkd blocks it because Cloud Control cannot apply it.</strong>
            <strong v-else>cdkd blocks this removal because CloudFormation rejects it.</strong>
            <div v-if="row.measurement.onlyWhileDeclared"
            >The refusal requires at least one of these settings to remain in the template — {{ row.measurement.onlyWhileDeclared.join(', ') }}.</div>
            <div
              v-if="
                row.measurement.onlyWhileUndeclared &&
                row.measurement.verdict === 'kept-cfn-parity'
              "
            >The old value is kept only when the template omits all of these settings — {{ row.measurement.onlyWhileUndeclared.join(', ') }}. Declaring any of them resets the removed value.</div>
            <div v-else-if="row.measurement.onlyWhileUndeclared"
            >The refusal applies only if the template omits all of the following — {{ row.measurement.onlyWhileUndeclared.join(', ') }}.</div>
            <div v-if="row.measurement.onlyWhileMemberDeclared"
            >The refusal applies only while {{ row.measurement.onlyWhileMemberDeclared.property }} declares {{ row.measurement.onlyWhileMemberDeclared.member }}.</div>
            <div v-if="row.measurement.onlyWhileRecordedMember"
            >The refusal applies only while the recorded {{ row.measurement.onlyWhileRecordedMember.property }} has {{ row.measurement.onlyWhileRecordedMember.member }} {{ row.measurement.onlyWhileRecordedMember.value }}.</div>
            <div v-if="row.measurement.onlyWhileSetUnchanged"
            >Also requires unchanged membership in {{ row.measurement.onlyWhileSetUnchanged }}. Reordering does not change membership.</div>
            <div v-if="row.measurement.onlyWhileSiblingValue"
            >The refusal applies only while the template sets {{ row.measurement.onlyWhileSiblingValue.property }} to {{ row.measurement.onlyWhileSiblingValue.values.join(' or ') }}{{ row.measurement.onlyWhileSiblingValue.orUndeclared ? ', or omits it' : '' }}.</div>
            <div v-if="row.measurement.unlessSiblingChanges">The refusal applies unless the same update gives one of these settings a different value — {{ row.measurement.unlessSiblingChanges.join(', ') }}. Removing one of them, or changing only the tags, does not count.{{
                row.measurement.liftNeedsUnchanged
                  ? ` The removal stays refused while ${row.measurement.liftNeedsUnchanged} changes too.`
                  : ''
              }}</div>
            <div v-if="row.measurement.keptWhenAllowed"
            >When the conditions above allow the removal, it keeps the old value in AWS in both updates.</div>
            <div v-if="row.measurement.refusedWhenEmptied"
            >An empty list also triggers this refusal.</div>
            <div v-if="row.measurement.removeReadBack"
            >When none of these keys is declared, cdkd also removes {{ row.measurement.removeReadBack.join(', ') }} from the live model.</div>
            <div v-if="row.measurement.omitRemoval"
            >cdkd omits the removal from the update because {{ row.measurement.omitRemoval }}.</div>
            <div v-if="row.measurement.cause">{{ row.measurement.cause }}</div>
            <div v-if="row.measurement.nextStep">To proceed, {{ row.measurement.nextStep }}.</div>
            <div v-if="row.measurement.onlyViaCloudControl"
            >This refusal applies only on the Cloud Control route.</div>
            <a v-if="safeUrl(row.measurement.evidence)" :href="safeUrl(row.measurement.evidence)"
            >Measurement evidence</a>
            <span v-else>{{ row.measurement.evidence }}</span>
          </template>
          <strong v-else
          >No measured outcome for this property. Verify the change in a disposable stack.</strong>
          <div v-if="row.sdk"
          >This type also has an SDK provider. Check the update path before applying this result.</div>
        </div>
      </details>
      <button v-if="limit < matches.length" type="button" @click="showMore">
        Show {{ Math.min(pageSize, matches.length - limit) }} more
      </button>
    </template>
  </section>
</template>

<style scoped>
.removals {
  margin-block: var(--cdkd-space-5);
  font-size: var(--cdkd-type-small-size);
  color: var(--cdkd-color-text);
}

.filters,
.stats,
summary {
  display: flex;
  align-items: center;
  gap: var(--cdkd-space-3);
}

.filters,
.stats {
  flex-wrap: wrap;
}

label {
  display: grid;
  gap: var(--cdkd-space-1);
  font-weight: var(--cdkd-weight-medium);
  flex: 1 1 10rem;
  min-width: 0;
}

label:first-child {
  flex-grow: 3;
  flex-basis: 16rem;
}

input,
select,
button {
  font: inherit;
  color: inherit;
  background: var(--cdkd-color-surface);
  min-width: 0;
  min-height: var(--cdkd-size-control-height);
  padding: var(--cdkd-space-2) var(--cdkd-space-3);
  border: 1px solid var(--cdkd-color-border);
  border-radius: var(--cdkd-radius-md);
}

.stats {
  justify-content: space-between;
  padding-block: var(--cdkd-space-3);
  color: var(--cdkd-color-text-secondary);
  font-variant-numeric: tabular-nums;
}

details {
  border-top: 1px solid var(--cdkd-color-border-subtle);
  &[open] summary::before {
    transform: rotate(45deg);
  }
}

summary,
button {
  cursor: pointer;
}

summary {
  padding: var(--cdkd-space-3) var(--cdkd-space-1);
  list-style: none;
}

summary::-webkit-details-marker {
  display: none;
}

summary::before {
  content: '';
  width: 0.45rem;
  height: 0.45rem;
  flex: none;
  border-bottom: 2px solid currentColor;
  border-right: 2px solid currentColor;
  transform: rotate(-45deg);
}

.identity,
.explanation {
  display: grid;
  overflow-wrap: anywhere;
  min-width: 0;
}

.identity {
  font-family: var(--cdkd-font-mono);
  & span {
    color: var(--cdkd-color-text-secondary);
    font-size: var(--cdkd-type-caption-size);
  }
}

.outcome {
  margin-inline-start: auto;
  white-space: nowrap;
  font-weight: var(--cdkd-weight-semibold);
}

[data-result='Refuse'] {
  color: var(--cdkd-color-danger);
}
[data-result='Keep'] {
  color: var(--cdkd-color-warning);
}
[data-result='Reset'] {
  color: var(--cdkd-color-success);
}
[data-result='Unmeasured'] {
  color: var(--cdkd-color-text-muted);
}

.explanation {
  background: var(--cdkd-color-surface-alt);
  padding: var(--cdkd-space-4);
  margin-bottom: var(--cdkd-space-3);
  gap: var(--cdkd-space-2);
}

button {
  margin-top: var(--cdkd-space-3);
}
summary:hover,
button:hover {
  color: var(--cdkd-color-link);
}
</style>
