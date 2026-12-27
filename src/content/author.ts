/**
 * Who made this installation of KAIROS, and how to reach them.
 *
 * KAIROS is a diploma project, and the assignment asks the application itself
 * to say who wrote it. The repository is public, so the author's personal data
 * does not live in it: every value comes from `NEXT_PUBLIC_AUTHOR_*` variables
 * set where the app is deployed. Unset, the pages that use this say so in
 * neutral words rather than invent a name or an address.
 *
 * `NEXT_PUBLIC_` because the values are public by intent (they are printed on
 * the About page) and the same module serves client components. Read through
 * literal `process.env.NAME` accesses, which is the form Next.js inlines into a
 * client bundle.
 */

export interface AuthorInfo {
  /** The author's name, as it should appear on the About page. */
  name: string | null;
  /** The contact address for the project and for privacy requests. */
  email: string | null;
  /** The school the diploma project is defended at. */
  school: string | null;
  /** The supervisor (ръководител-консултант). */
  supervisor: string | null;
}

/** A trimmed non-empty string, or null. */
function clean(raw: string | undefined): string | null {
  const value = raw?.trim();
  return value === undefined || value === "" ? null : value;
}

/** A plausible address or nothing: a typo must not become a broken mailto link. */
function cleanEmail(raw: string | undefined): string | null {
  const value = clean(raw);
  return value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

export interface AuthorEnv {
  NEXT_PUBLIC_AUTHOR_NAME?: string;
  NEXT_PUBLIC_AUTHOR_EMAIL?: string;
  NEXT_PUBLIC_AUTHOR_SCHOOL?: string;
  NEXT_PUBLIC_AUTHOR_SUPERVISOR?: string;
}

/** Parse the author variables. Pure, so tests can pass their own source. */
export function authorFromEnv(source: AuthorEnv): AuthorInfo {
  return {
    name: clean(source.NEXT_PUBLIC_AUTHOR_NAME),
    email: cleanEmail(source.NEXT_PUBLIC_AUTHOR_EMAIL),
    school: clean(source.NEXT_PUBLIC_AUTHOR_SCHOOL),
    supervisor: clean(source.NEXT_PUBLIC_AUTHOR_SUPERVISOR),
  };
}

/** The author of this deployment. */
export function currentAuthor(): AuthorInfo {
  return authorFromEnv({
    NEXT_PUBLIC_AUTHOR_NAME: process.env.NEXT_PUBLIC_AUTHOR_NAME,
    NEXT_PUBLIC_AUTHOR_EMAIL: process.env.NEXT_PUBLIC_AUTHOR_EMAIL,
    NEXT_PUBLIC_AUTHOR_SCHOOL: process.env.NEXT_PUBLIC_AUTHOR_SCHOOL,
    NEXT_PUBLIC_AUTHOR_SUPERVISOR: process.env.NEXT_PUBLIC_AUTHOR_SUPERVISOR,
  });
}

/**
 * The public repository of the source code, from NEXT_PUBLIC_AUTHOR_REPOSITORY.
 * Only an https URL is shown: anything else is a configuration mistake, and a
 * link to it would be one too.
 */
export function repositoryUrlFrom(raw: string | undefined): string | null {
  const value = clean(raw);
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

export function currentRepositoryUrl(): string | null {
  return repositoryUrlFrom(process.env.NEXT_PUBLIC_AUTHOR_REPOSITORY);
}
