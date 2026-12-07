/**
 * Reading what an Application API answers a document that selects a field its schema does
 * not have yet. A GraphQL server checks a whole document against its schema before it runs
 * any of it, so one newer field refuses the request: HTTP 400, with one error for each
 * thing it does not know, code `GRAPHQL_VALIDATION_FAILED`, and nothing done.
 *
 * Almost every SDK call simply needs the Application API it was built against (the README's
 * compatibility table). A call a game makes at run time must not stop working on a tier
 * whose API is one release behind for a field the game may not need, so such a call asks
 * with the field, and on exactly this refusal asks again without it.
 */
import { visit, type DocumentNode } from 'graphql';
import { CrowdyGraphQLError, CrowdyHttpError, type CrowdyGraphQLErrorPayload } from './errors.js';

/** The entries of `errors[]` an error carries: a GraphQL error's own, or a 400's JSON body's. */
function refusalEntries(error: unknown): CrowdyGraphQLErrorPayload[] | null {
  if (error instanceof CrowdyGraphQLError) return error.graphqlErrors;
  if (!(error instanceof CrowdyHttpError) || error.status !== 400) return null;
  try {
    const body = JSON.parse(error.body) as { errors?: unknown };
    return Array.isArray(body?.errors) ? (body.errors as CrowdyGraphQLErrorPayload[]) : null;
  } catch {
    return null;
  }
}

/**
 * True when `error` is an Application API refusing a document for one reason alone: its
 * schema has no `field` on `type`. Every entry of the refusal must say exactly that (the
 * validation code, and graphql's own sentence for an unknown field), so a document refused
 * for anything else as well is not taken for this: asking again without the field would be
 * refused again.
 */
export function refusedOnlyForUnknownField(error: unknown, type: string, field: string): boolean {
  const entries = refusalEntries(error);
  if (!entries || entries.length === 0) return false;
  const sentence = `Cannot query field "${field}" on type "${type}".`;
  return entries.every(
    (entry) =>
      entry?.extensions?.code === 'GRAPHQL_VALIDATION_FAILED' &&
      typeof entry.message === 'string' &&
      // graphql may add a suggestion after the sentence ("Did you mean ...?").
      (entry.message === sentence || entry.message.startsWith(`${sentence} `)),
  );
}

/**
 * `document` without the field `field` wherever it is selected directly under the root
 * field `under`: the same operation, name and variables, for an Application API whose schema
 * does not have the field yet.
 */
export function withoutField<TDocument extends DocumentNode>(document: TDocument, under: string, field: string): TDocument {
  let depth = 0;
  let inside = false;
  return visit(document, {
    Field: {
      enter(node) {
        if (depth === 1 && inside && node.name.value === field) return null;
        if (depth === 0) inside = node.name.value === under;
        depth += 1;
        return undefined;
      },
      leave() {
        depth -= 1;
      },
    },
  }) as TDocument;
}
