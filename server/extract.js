import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod/v4"; // the SDK's output-format helper reads Zod 4 schemas

export const UNITS = ["", "tsp", "tbsp", "cup", "fl oz", "g", "kg", "oz", "lb", "ml", "l", "stick", "each", "pinch"];
export const CATS = ["Baking staples", "Dairy & eggs", "Sugar & sweeteners", "Mix-ins", "Spices & extracts", "Produce", "Other"];

const Recipe = z.object({
  isRecipe: z.boolean().describe("false if the source holds no cookie or baking recipe"),
  problem: z.string().describe("why no recipe could be read; empty when isRecipe is true"),
  name: z.string(),
  link: z.string().describe("a web address for this recipe if one is printed or visible in the source, such as the URL in the footer of a printed web page; copy it exactly; empty if none"),
  yieldCount: z.number().describe("cookies the recipe makes as written"),
  ingredients: z.array(z.object({
    qty: z.number().nullable().describe("decimal amount; 2 1/4 -> 2.25; null for 'to taste'"),
    unit: z.enum(UNITS),
    item: z.string().describe("short shopping name, lowercase, e.g. 'all-purpose flour', 'unsalted butter', 'large egg'"),
    prep: z.string().describe("e.g. 'softened', or empty"),
    category: z.enum(CATS),
  })),
  steps: z.array(z.string()),
  prepMinutes: z.number().describe("hands-on mixing and shaping time"),
  chillMinutes: z.number().describe("minimum chill or rest before baking; 0 if none"),
  bakeMinutes: z.number().describe("per sheet; upper end of any range"),
  ovenTempF: z.number().describe("Fahrenheit; convert from Celsius"),
  cookiesPerSheet: z.number().describe("from the spacing; 12 if not stated"),
  coolMinutes: z.number(),
  doughKeepsDays: z.number().describe("days the dough keeps refrigerated; 0 if it should be baked right away"),
  freezable: z.boolean().describe("dough or baked cookies freeze well"),
  makeAheadTip: z.string().describe("one short sentence"),
  decorating: z.string().describe("icing or decorating after baking; empty if none"),
  decorateMinutes: z.number().describe("0 if none"),
  cookiePhoto: z.object({
    found: z.boolean().describe("true only if an attached image contains a real photograph of the finished cookies (not a drawing, icon, logo or the recipe text)"),
    image: z.number().describe("which attached image the photograph is in, counting from 1; 0 if none"),
    left: z.number().describe("left edge of the photograph, as a fraction of that image's width (0 to 1)"),
    top: z.number().describe("top edge, as a fraction of the image's height (0 to 1)"),
    right: z.number().describe("right edge, as a fraction of the image's width (0 to 1)"),
    bottom: z.number().describe("bottom edge, as a fraction of the image's height (0 to 1)"),
  }).describe("where a photo of the finished cookies appears in the attached images, so it can be cropped out; found=false and zeros when there are no images or no such photo"),
});

const INSTRUCTIONS = `Extract the cookie recipe in this source into structured data for a home baking planner.
- Write quantities as decimals and use the larger number of any range.
- Include sub-recipes such as icing, glaze or filling in the ingredient list.
- Name each ingredient the way it would appear on a shopping list, so the same ingredient from different recipes can be combined.
- If a time, temperature or yield is missing, estimate it for this style of cookie.
- If the source holds no recipe, set isRecipe to false and say why in problem.`;

let client;
const getClient = () => (client ??= new Anthropic());

export class ExtractError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

/* One structured-output call to Claude, with errors turned into messages people can act on. */
async function askClaude({ schema, maxTokens, effort, content, what }) {
  let response;
  try {
    response = await getClient().beta.messages.parse({
      model: process.env.CLAUDE_MODEL || "claude-opus-5-5",
      max_tokens: maxTokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort, format: betaZodOutputFormat(schema) },
      messages: [{ role: "user", content }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new ExtractError("The server's Anthropic API key was rejected.", 503);
    if (err instanceof Anthropic.RateLimitError) throw new ExtractError("Claude is busy right now. Try again in a minute.", 429);
    if (err instanceof Anthropic.BadRequestError) throw new ExtractError(`Claude couldn't take that input: ${err.message}`, 400);
    if (err instanceof Anthropic.APIError) throw new ExtractError(`Claude had a problem ${what}. Try again.`, 502);
    throw err;
  }
  if (response.stop_reason === "refusal") throw new ExtractError("Claude declined this one.");
  if (response.stop_reason === "max_tokens") throw new ExtractError("That was too long to handle in one go.");
  return response.parsed_output;
}

const Matches = z.object({
  groups: z.array(z.object({
    shopFor: z.string().describe("the clearest name to put on the shopping list for this group"),
    items: z.array(z.string()).describe("two or more names from the list, copied exactly"),
    why: z.string().describe("a few words, e.g. 'Crisco is a brand of shortening'"),
  })),
  typos: z.array(z.object({
    name: z.string().describe("a name from the list, copied exactly, that is misspelled"),
    correct: z.string().describe("the correctly spelled ingredient name"),
  })).describe("clear misspellings only, like 'baker soda' -> 'baking soda'; not brand names or other wordings"),
});

/** Which names on a shopping list are the same thing to buy (brand names, regional names, other wordings). */
export async function suggestMatches(names) {
  if (!process.env.ANTHROPIC_API_KEY) throw new ExtractError("The server has no ANTHROPIC_API_KEY, so it can't suggest matches.", 503);
  const out = await askClaude({
    schema: Matches, maxTokens: 4000, effort: "low", what: "finding matches",
    content: [{ type: "text", text: `These ingredient names come from a household's combined cookie-baking shopping list. Group the names a shopper would buy as the same product: brand names, regional names and other wordings of one thing, such as "Crisco" and "vegetable shortening", or "vanilla almond bark" and "white chocolate" for melting and coating.
Keep apart anything that is a different purchase, even if similar: salted vs unsalted butter, light vs dark brown sugar, semisweet vs milk vs white chocolate, bread flour vs all-purpose flour, kosher vs table salt, baking soda vs baking powder.
Only return groups of two or more names, copying each name exactly as written below. Return no groups if nothing matches.
Separately, list any names that are clearly misspelled (for example "baker soda" for "baking soda", "vanila extract"), with the correct spelling. Leave out anything that is just a different wording or a brand.

<names>
${names.map((n) => `- ${n}`).join("\n")}
</names>` }],
  });
  const known = new Set(names);
  return {
    groups: (out?.groups || []).map((g) => ({ ...g, items: [...new Set(g.items.filter((n) => known.has(n)))] })).filter((g) => g.items.length >= 2 && g.shopFor.trim()),
    typos: (out?.typos || []).filter((t) => known.has(t.name) && t.correct.trim() && t.correct.trim().toLowerCase() !== t.name.toLowerCase()),
  };
}

/**
 * Read a recipe with Claude.
 * @param {{text?: string, images?: {media_type: string, data: string}[]}} source
 */
export async function extractRecipe({ text = "", images = [] }) {
  if (!process.env.ANTHROPIC_API_KEY) throw new ExtractError("The server has no ANTHROPIC_API_KEY, so it can't read recipes yet.", 503);
  const content = [
    ...images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } })),
    {
      type: "text",
      text: images.length
        ? `${INSTRUCTIONS}\n\nThe recipe is in the ${images.length > 1 ? `${images.length} attached photos, in page order` : "attached photo"}. Read every ingredient carefully, including handwritten notes. If a page also shows a photograph of the finished cookies, give its bounding box in cookiePhoto so it can be cropped out: the edges of the photograph itself, not the whole page.${text ? `\n\nNote from the baker: ${text}` : ""}`
        : `${INSTRUCTIONS}\n\n<source>\n${text}\n</source>`,
    },
  ];

  const out = await askClaude({ schema: Recipe, maxTokens: 16000, effort: "medium", content, what: "reading the recipe" });
  if (!out) throw new ExtractError("Claude's answer couldn't be read. Try again.", 502);
  if (!out.isRecipe || !out.ingredients.length) throw new ExtractError(out.problem || "No recipe found there.");
  const { isRecipe, problem, ...recipe } = out;
  return recipe;
}
