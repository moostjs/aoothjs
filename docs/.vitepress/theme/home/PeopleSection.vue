<script setup lang="ts">
import MarkedCode from "./MarkedCode.vue";
import SectionHead from "./SectionHead.vue";

/** One table behind `AsArbacDbController`, and what it answers two people. */
const ROWS = [
  [1, "Book shop", "North", 420, 96],
  [2, "Kiosk", "South", 960, 310],
  [3, "Cafe", "North", 180, 41],
  [4, "Bakery", "West", 275, 88],
  [5, "Yoga studio", "North", 640, 205],
] as const;

const PEOPLE = [
  {
    id: "ana",
    name: "Ana",
    role: "sales, North",
    rule: "The role “sales”: own region only, no margin",
    code: `
defineRole<User>().id("sales").use(
  allowTableRead("orders", {
    scope: (user: User) => ({
      ‹rows|filter: { region: user.region }›,
      ‹columns|projection: { margin: 0 }›,
    }),
  }),
).build()`,
    sees: ROWS.map((row) => row[2] === "North"),
    margin: false,
    asks: [
      ["/orders/query?$sort=-margin", "400", 'Unknown field "margin"'],
      ["/orders/one/2", "404", "Not found"],
    ],
  },
  {
    id: "ben",
    name: "Ben",
    role: "finance",
    rule: "The role “finance”: every row and column",
    code: `
defineRole().id("finance").use(
  allowTableRead("orders"),
).build()`,
    sees: ROWS.map(() => true),
    margin: true,
    asks: [
      ["/orders/query?$sort=-margin", "200", "sorted by margin"],
      ["/orders/one/2", "200", "Kiosk, South"],
    ],
  },
];
</script>

<template>
  <section class="slant">
    <div class="inner">
      <SectionHead
        title="Choose what each role can see."
        line="A role decides which rows and columns a user gets. Pick a person: the request stays the same, the answer changes."
        more="/moost/db-controllers"
        about="rows and columns by role"
      />
      <div class="stage show">
        <fieldset>
          <legend>Who asks for the orders?</legend>
          <label v-for="person in PEOPLE" :key="person.id">
            <input
              class="visually-hidden"
              type="radio"
              name="person"
              autocomplete="off"
              :value="person.id"
              :checked="person.id === 'ana'"
            /><b>{{ person.name }}</b
            >{{ person.role }}
          </label>
        </fieldset>
        <template v-for="person in PEOPLE" :key="person.id">
          <div :class="['role', 'sheet', 'night', person.id]">
            <p class="file">{{ person.rule }}</p>
            <MarkedCode :code="person.code" />
          </div>
          <div :class="['answer', person.id]">
            <table>
              <caption>
                <code>GET /orders/query</code>
              </caption>
              <thead>
                <tr>
                  <th>id</th>
                  <th>customer</th>
                  <th>region</th>
                  <th>total</th>
                  <th :class="{ hidden: !person.margin }">margin</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, i) in ROWS" :key="row[0]" :class="{ gone: !person.sees[i] }">
                  <template v-if="person.sees[i]">
                    <td v-for="(cell, j) in row.slice(0, 4)" :key="j">{{ cell }}</td>
                    <td v-if="person.margin">{{ row[4] }}</td>
                    <td v-else class="hidden"><span class="visually-hidden">not sent</span></td>
                  </template>
                  <td v-else colspan="5"><span class="visually-hidden">not sent</span></td>
                </tr>
              </tbody>
            </table>
            <p v-for="[path, status, text] in person.asks" :key="path" class="ask">
              <code>{{ path }}</code>
              <b :class="{ ok: status === '200' }">{{ status }}</b>
              <span>{{ text }}</span>
            </p>
          </div>
        </template>
      </div>
      <p class="note">A hidden row or column is answered as if it did not exist.</p>
    </div>
  </section>
</template>

<style scoped>
.note {
  margin: 20px 0 0;
  color: var(--vp-c-text-2);
  font-size: 15.5px;
}
.stage {
  display: grid;
  gap: 20px;
}
.stage > * {
  min-width: 0;
}
fieldset {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  margin: 0;
  padding: 0;
  border: 0;
}
legend {
  margin-bottom: 12px;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 720;
}
label {
  display: grid;
  padding: 12px 18px;
  border: 2px solid var(--tone);
  border-radius: 14px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 15px;
  line-height: 1.4;
  cursor: pointer;
}
label:nth-of-type(1) {
  --tone: #c21d7f;
}
label:nth-of-type(2) {
  --tone: #0b7196;
}
label b {
  color: var(--vp-c-text-1);
  font-family: var(--font-display);
  font-stretch: 108%;
  font-size: 20px;
  font-weight: 760;
}
label:hover {
  background: color-mix(in srgb, var(--tone) 12%, var(--vp-c-bg));
}
label:has(:checked),
label:has(:checked) b {
  color: #fff;
}
label:has(:checked) {
  background: var(--tone);
}
label:has(:focus-visible) {
  outline: 2px solid var(--vp-c-text-1);
  outline-offset: 2px;
}
/* The state of the radio buttons: it works without JavaScript. */
.stage:has([value="ana"]:checked) .ben,
.stage:has([value="ben"]:checked) .ana {
  display: none;
}

.answer {
  overflow: hidden;
  border-radius: 14px;
  background: var(--vp-c-bg);
  box-shadow: 0 24px 44px -30px rgba(6, 42, 62, 0.6);
}
table {
  display: table;
  width: 100%;
  margin: 0;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
}
caption {
  padding: 14px 20px 10px;
  font-size: 15px;
  text-align: left;
}
code {
  font-family: var(--vp-font-family-mono);
  font-weight: 600;
}
:is(th, td) {
  height: 41px;
  padding: 0 20px;
  border: 0;
  border-top: 1px solid var(--line);
  background: none;
  color: var(--vp-c-text-1);
  font-size: 16px;
  text-align: left;
}
th {
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 13.5px;
  font-weight: 500;
}
td:nth-child(2) {
  font-weight: 650;
}
/* What the person never receives. */
.hidden {
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, #db2592 26%, transparent) 0 4px,
    color-mix(in srgb, #db2592 9%, transparent) 4px 10px
  );
}
th.hidden {
  color: var(--pink);
  text-decoration: line-through;
}
.gone td {
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, #25afdb 26%, transparent) 0 4px,
    color-mix(in srgb, #25afdb 9%, transparent) 4px 10px
  );
}
.ask {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 14px;
  margin: 0;
  padding: 9px 20px;
  border-top: 1px solid var(--line);
  font-size: 15px;
}
.ask code {
  font-size: 14px;
}
.ask b {
  margin-left: auto;
  padding: 1px 10px;
  border-radius: 6px;
  background: #c21d7f;
  color: #fff;
  font-size: 13.5px;
}
.ask .ok {
  background: #0a7550;
}
.ask span {
  min-width: 11em;
}
@media (min-width: 1000px) {
  .stage {
    grid-template-columns: minmax(0, 5fr) minmax(0, 7fr);
    grid-template-rows: auto 1fr;
    gap: 20px 32px;
  }
  .role {
    align-self: start;
    grid-area: 2 / 1;
  }
  .answer {
    grid-area: 1 / 2 / 3;
  }
}
@media (max-width: 479px) {
  :is(th, td) {
    padding: 0 9px;
    font-size: 14px;
  }
  th {
    font-size: 12px;
  }
  caption,
  .ask {
    padding-inline: 12px;
  }
}
</style>
