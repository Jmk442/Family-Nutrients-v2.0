// Server-side input validation and allergen screening for meal plans.
//
// The allergen screen is a word match against meal text. It catches plans that
// openly name an allergen. It cannot detect ingredients the AI leaves out of its
// text, so the UI must always tell people to check labels.

import type { FamilyMember, FamilyProfile } from "@/app/page";

export const MAX_MEMBERS = 12;
export const MAX_ALLERGENS = 15;

const WEEK_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MEAL_TYPES = ["breakfast", "lunch", "dinner"] as const;
const SERVING_MODES = ["shared", "shared-base-split-protein", "split-components", "parallel", "separate"];
const ROLES = ["adult", "child", "grandparent", "other"];
const KNOWN_NEEDS = [
  "fodmap", "vegetarian", "vegan", "highprotein", "diabetic", "osteoporosis", "lowsensory",
  "texturemodified", "nutdrinks", "glutenfree", "dairyfree", "halal", "kosher",
  "culturalfoodcalendar", "allergies", "none",
];

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

export type ProfileResult =
  | { ok: true; profile: FamilyProfile }
  | { ok: false; error: string };

// Collapses control characters and line breaks so one field cannot imitate
// another line of the AI instructions.
function cleanText(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim()
    : "";
}

const fail = (error: string): ProfileResult => ({ ok: false, error });

export function validateProfile(input: unknown): ProfileResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return fail("The family profile could not be read. Please edit your family and try again.");
  }
  const raw = input as Record<string, unknown>;

  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    return fail("Add at least one family member in your profile before generating a meal plan.");
  }
  if (raw.members.length > MAX_MEMBERS) {
    return fail(`A plan can cover up to ${MAX_MEMBERS} people.`);
  }
  const budget = raw.weeklyBudget;
  if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0 || budget > 5000) {
    return fail("Enter a weekly budget between $1 and $5000.");
  }
  const householdName = cleanText(raw.householdName);
  if (householdName.length > 80) return fail("The household name is too long.");

  const members: FamilyMember[] = [];
  const seenNames = new Set<string>();

  for (const entry of raw.members as unknown[]) {
    if (!entry || typeof entry !== "object") return fail("A family member could not be read.");
    const m = entry as Record<string, unknown>;

    const name = cleanText(m.name);
    if (!name || name.length > 40) return fail("Each person needs a name of up to 40 characters.");
    // Plate instructions are matched by name, so two people cannot share one.
    if (seenNames.has(name.toLowerCase())) {
      return fail(`Two people are called ${name}. Give each person a different name so their meals are not mixed up.`);
    }
    seenNames.add(name.toLowerCase());

    if (typeof m.role !== "string" || !ROLES.includes(m.role)) return fail(`Choose who ${name} is.`);

    if (!Array.isArray(m.needs) || !m.needs.every((n) => typeof n === "string" && KNOWN_NEEDS.includes(n))) {
      return fail(`The dietary needs for ${name} could not be read. Please edit and save them again.`);
    }
    const needs = [...new Set(m.needs as string[])];

    let allergens: string[] = [];
    if (needs.includes("allergies")) {
      const list = Array.isArray(m.allergens) ? m.allergens.map(cleanText).flatMap(splitEntry) : [];
      allergens = [...new Set(list)];
      if (allergens.length === 0) {
        return fail(`Food allergies is selected for ${name}, but no foods are listed. Edit ${name} and add them.`);
      }
      if (allergens.length > MAX_ALLERGENS || allergens.some((a) => a.length > 40)) {
        return fail(`List up to ${MAX_ALLERGENS} allergens for ${name}, each up to 40 characters.`);
      }
      const unusable = allergens.find((a) => termsFor(a).length === 0);
      if (unusable) return fail(`"${unusable}" is not a food we can check for ${name}. Please reword it.`);
    }

    const age = cleanText(m.age);
    if (age.length > 20) return fail(`The age for ${name} is too long.`);
    const professionalNotes = cleanText(m.professionalNotes);
    if (professionalNotes.length > 500) return fail(`Keep the notes for ${name} under 500 characters.`);

    const days = m.attendanceDays;
    if (days !== undefined && (!Array.isArray(days) || !days.every((d) => WEEK_DAYS.includes(d as string)))) {
      return fail(`The days at home for ${name} could not be read.`);
    }

    const iddsi = m.iddsiLevel;
    if (iddsi !== undefined && (!Number.isInteger(iddsi) || (iddsi as number) < 0 || (iddsi as number) > 7)) {
      return fail(`The IDDSI level for ${name} must be between 0 and 7.`);
    }

    members.push({
      id: cleanText(m.id).slice(0, 40),
      name,
      role: m.role as FamilyMember["role"],
      age: age || undefined,
      needs,
      allergens: allergens.length ? allergens : undefined,
      attendanceDays: days as string[] | undefined,
      professionalNotes: professionalNotes || undefined,
      iddsiLevel: iddsi as number | undefined,
    });
  }

  return {
    ok: true,
    profile: { householdName, members, weeklyBudget: budget, budgetFlexible: raw.budgetFlexible === true },
  };
}

// ---------------------------------------------------------------------------
// Plan shape
// ---------------------------------------------------------------------------

export type CheckedVariant = { memberName: string; variant: string; preparationNote: string | null };
export type CheckedMeal = {
  name: string;
  note: string | null;
  cost: number;
  mealServingMode: string;
  memberVariants: CheckedVariant[];
};
export type CheckedDay = { day: string; breakfast: CheckedMeal; lunch: CheckedMeal; dinner: CheckedMeal };
export type CheckedPlan = {
  days: CheckedDay[];
  shopping: { store: string; items: number; est: number; savings: number; keyItems: string[] }[];
  weeklyTotal: number;
  nutritionHighlight?: string;
  auditTrail: string[];
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

function readMeal(value: unknown): CheckedMeal | null {
  if (!value || typeof value !== "object") return null;
  const m = value as Record<string, unknown>;
  const name = cleanText(m.name);
  if (!name) return null;
  const rawVariants = m.memberVariants ?? [];
  if (!Array.isArray(rawVariants)) return null;

  const memberVariants: CheckedVariant[] = [];
  for (const v of rawVariants as unknown[]) {
    // A plate instruction we cannot read might be a safety one, so reject the plan.
    if (!v || typeof v !== "object") return null;
    const r = v as Record<string, unknown>;
    const memberName = cleanText(r.memberName);
    const variant = cleanText(r.variant);
    if (!memberName || !variant) return null;
    memberVariants.push({ memberName, variant, preparationNote: cleanText(r.preparationNote) || null });
  }
  return {
    name,
    note: cleanText(m.note) || null,
    cost: num(m.cost),
    mealServingMode: SERVING_MODES.includes(m.mealServingMode as string) ? (m.mealServingMode as string) : "shared",
    memberVariants,
  };
}

// Returns null when the plan is not a complete Monday to Sunday week.
export function readPlan(value: unknown): CheckedPlan | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  if (!Array.isArray(p.days) || p.days.length !== 7) return null;

  const days: CheckedDay[] = [];
  for (const expected of WEEK_DAYS) {
    const d = (p.days as Record<string, unknown>[]).find((x) => x && x.day === expected);
    if (!d) return null;
    const [breakfast, lunch, dinner] = MEAL_TYPES.map((t) => readMeal(d[t]));
    if (!breakfast || !lunch || !dinner) return null;
    days.push({ day: expected, breakfast, lunch, dinner });
  }

  const shopping = (Array.isArray(p.shopping) ? (p.shopping as Record<string, unknown>[]) : [])
    .filter((s) => s && typeof s === "object" && cleanText(s.store))
    .map((s) => ({
      store: cleanText(s.store),
      items: num(s.items),
      est: num(s.est),
      savings: num(s.savings),
      keyItems: Array.isArray(s.keyItems) ? s.keyItems.map(cleanText).filter(Boolean) : [],
    }));

  const meta = p.planMeta as { auditTrail?: unknown } | undefined;
  return {
    days,
    shopping,
    weeklyTotal: num(p.weeklyTotal),
    nutritionHighlight: cleanText(p.nutritionHighlight) || undefined,
    auditTrail: Array.isArray(meta?.auditTrail) ? meta.auditTrail.map(cleanText).filter(Boolean) : [],
  };
}

// ---------------------------------------------------------------------------
// Allergen screen
// ---------------------------------------------------------------------------

// aliases: what a person may type. freeNames: words whose "-free" form clears the whole group.
type AllergenGroup = { aliases: string[]; freeNames: string[]; terms: string[]; safePhrases?: string[] };

// Terms include common dishes that normally contain the allergen.
const GROUPS: AllergenGroup[] = [
  {
    aliases: ["peanut", "groundnut", "nut"], freeNames: ["peanut", "nut"],
    terms: ["peanut", "groundnut", "satay"],
  },
  {
    aliases: ["tree nut", "treenut", "nut"], freeNames: ["tree nut", "nut"],
    terms: ["tree nut", "almond", "cashew", "walnut", "pecan", "pistachio", "hazelnut", "macadamia", "brazil nut",
      "pine nut", "pesto", "praline", "marzipan", "frangipane", "nutella", "dukkah", "mixed nut", "nut butter", "nut"],
    safePhrases: ["nutmeg", "butternut", "coconut", "doughnut", "donut", "chestnut mushroom", "water chestnut"],
  },
  {
    aliases: ["milk", "dairy", "lactose", "cow's milk", "cows milk"], freeNames: ["dairy", "milk"],
    terms: ["milk", "dairy", "cheese", "cheesy", "butter", "buttery", "buttered", "cream", "creamy", "yoghurt", "yogurt",
      "custard", "ghee", "whey", "casein", "ricotta", "feta", "parmesan", "mozzarella", "cheddar", "halloumi",
      "haloumi", "paneer", "tzatziki", "ice cream", "bechamel", "béchamel", "pesto", "latte", "milo"],
    safePhrases: ["coconut milk", "coconut cream", "coconut yoghurt", "coconut yogurt", "almond milk", "oat milk",
      "soy milk", "rice milk", "peanut butter", "almond butter", "nut butter", "butter bean", "butter lettuce",
      "cream of tartar"],
  },
  {
    aliases: ["egg"], freeNames: ["egg"],
    terms: ["egg", "omelette", "omelet", "frittata", "quiche", "mayonnaise", "mayo", "aioli", "meringue", "pavlova",
      "french toast", "hollandaise", "carbonara", "shakshuka", "pancake", "custard"],
    safePhrases: ["eggplant"],
  },
  {
    aliases: ["wheat", "gluten", "coeliac", "celiac"], freeNames: ["gluten", "wheat"],
    terms: ["wheat", "gluten", "bread", "toast", "toastie", "pasta", "spaghetti", "penne", "lasagne", "lasagna", "macaroni",
      "noodle", "couscous", "flour", "wrap", "tortilla", "pita", "bun", "roll", "sandwich", "cracker", "crumbed",
      "breadcrumb", "pastry", "pie", "pizza", "muffin", "pancake", "weet-bix", "weetbix", "semolina", "bulgur",
      "barley", "rye", "seitan", "crouton", "crumpet", "burger"],
    safePhrases: ["rice noodle", "rice paper roll", "corn tortilla", "rice flour", "almond flour", "buckwheat"],
  },
  {
    aliases: ["soy", "soya", "soybean"], freeNames: ["soy"],
    terms: ["soy", "soya", "soybean", "tofu", "tempeh", "edamame", "miso", "tamari", "teriyaki", "hoisin"],
  },
  {
    aliases: ["sesame"], freeNames: ["sesame"],
    terms: ["sesame", "tahini", "hummus", "hommus", "houmous", "halva", "dukkah", "za'atar", "zaatar", "baba ganoush"],
  },
  {
    aliases: ["fish", "seafood"], freeNames: ["fish", "seafood"],
    terms: ["fish", "salmon", "tuna", "cod", "barramundi", "snapper", "basa", "flathead", "whiting", "trout", "sardine",
      "anchovy", "anchovies", "mackerel", "seafood", "caesar", "worcestershire", "nicoise"],
  },
  {
    aliases: ["shellfish", "seafood", "crustacean", "mollusc", "prawn", "shrimp", "crab"], freeNames: ["shellfish", "seafood"],
    terms: ["shellfish", "crustacean", "mollusc", "prawn", "shrimp", "crab", "lobster", "scallop", "mussel", "oyster",
      "clam", "squid", "calamari", "octopus", "seafood", "laksa", "paella"],
    safePhrases: ["crab apple", "oyster mushroom"],
  },
  { aliases: ["lupin"], freeNames: ["lupin"], terms: ["lupin"] },
];

const normalise = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function singular(word: string): string {
  if (/ies$/.test(word) && word.length > 4) return word.slice(0, -3) + "y";
  if (/(oes|ches|shes|sses|xes)$/.test(word)) return word.slice(0, -2);
  if (/s$/.test(word) && !/ss$/.test(word)) return word.slice(0, -1);
  return word;
}

function groupsFor(allergen: string): AllergenGroup[] {
  const key = singular(normalise(allergen).replace(/\b(allergy|allergies|allergic to|products?)\b/g, "").trim());
  return GROUPS.filter((g) => g.aliases.includes(key));
}

type Term = { term: string; safe: string[]; freeNames: string[] };

// One entry may hold several foods ("eggs, kiwi and milk").
function splitEntry(entry: string): string[] {
  return entry.split(/\s*(?:,|;|\/|&|\+|\band\b|\bor\b)\s*/i).filter((p) => /\p{L}{2,}/u.test(p));
}

function termsFor(allergen: string): Term[] {
  const groups = groupsFor(allergen);
  if (groups.length === 0) {
    const term = singular(normalise(allergen));
    return /\p{L}{2,}/u.test(term) ? [{ term, safe: [], freeNames: [] }] : [];
  }
  return groups.flatMap((g) => g.terms.map((term) => ({ term, safe: g.safePhrases ?? [], freeNames: g.freeNames })));
}

const plural = (term: string) =>
  term.endsWith("y") && !/[aeiou]y$/.test(term)
    ? `(?:${escapeRe(term)}|${escapeRe(term.slice(0, -1))}ies)`
    : `${escapeRe(term)}(?:s|es)?`;

const word = (pattern: string) => new RegExp(`(?<!\\p{L})(?:${pattern})(?!\\p{L})`, "gu");

// True when the text says this exact food is left out ("no mayo", "egg-free"),
// or uses a "-free" form that covers the whole group ("egg-free" covers mayo).
// "No egg" alone does not clear mayo.
function deniesTerm(text: string, { term, freeNames }: Term): boolean {
  return stripDenied(text, term) !== text || freeNames.some((n) => word(`${plural(n)}[- ]free`).test(text));
}

function stripDenied(text: string, term: string): string {
  const t = plural(term);
  return text
    .replace(word(`${t}[- ]free`), " ")
    .replace(word(`(?:no|without|omit|skip|leave out|exclude|excluding|free of|free from)(?: the| any| added)? ${t}`), " ");
}

function namesTerm(text: string, { term, safe, freeNames }: Term): boolean {
  let t = text;
  for (const phrase of safe) t = t.replace(word(plural(phrase)), " ");
  // "gluten-free wrap", "dairy-free soft cheese"
  for (const n of freeNames) {
    t = t.replace(word(`${plural(n)}[- ]free (?:(?!with |and |or )\\p{L}+ )?${plural(term)}`), " ");
  }
  return word(plural(term)).test(stripDenied(t, term));
}

export type AllergenIssue = { member: string; allergen: string; day: string; meal: string; found: string };

// Checks what each person with a listed allergy would be served on the days they eat at home.
// If the shared dish names the allergen, that person's own plate note must say it is left out.
export function findAllergenIssues(plan: Pick<CheckedPlan, "days">, profile: FamilyProfile): AllergenIssue[] {
  const issues: AllergenIssue[] = [];
  for (const member of profile.members) {
    const days = member.attendanceDays?.length ? member.attendanceDays : WEEK_DAYS;
    for (const allergen of member.allergens ?? []) {
      const terms = termsFor(allergen);

      for (const day of plan.days) {
        if (!days.includes(day.day)) continue;
        for (const mealType of MEAL_TYPES) {
          const meal = day[mealType];
          const shared = normalise(`${meal.name}. ${meal.note ?? ""}`);
          const own = normalise(
            meal.memberVariants
              .filter((v) => normalise(v.memberName) === normalise(member.name))
              .map((v) => `${v.variant}. ${v.preparationNote ?? ""}`)
              .join(". ")
          );
          const hit = terms.find((t) =>
            own && namesTerm(own, t) ? true : namesTerm(shared, t) && !(own && deniesTerm(own, t))
          );
          if (hit) issues.push({ member: member.name, allergen, day: day.day, meal: mealType, found: hit.term });
        }
      }
    }
  }
  return issues;
}

// Wording the AI must use in a plate note so the check can recognise it.
export function freeWording(allergen: string): string {
  const groups = groupsFor(allergen);
  const names = groups.length ? groups.map((g) => g.freeNames[0]) : [singular(normalise(allergen))];
  return names.map((n) => `${n}-free`).join(" and ");
}
