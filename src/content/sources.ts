/**
 * What KAIROS is built from, for the About page: the libraries with their
 * licenses, the fonts, icons, illustration and map data, and the literature the
 * implementation follows.
 *
 * The assignment asks the application to name its sources, and the regulations
 * ask that ready-made libraries and models be named "while observing their
 * licenses". Two tests keep this list honest (tests/pages/aboutPage.test.tsx):
 * every production dependency in package.json has to appear here, and every
 * license string has to equal the `license` field of the installed package.
 *
 * What each item is used for is UI text and lives in the message files under
 * `aboutPage.components.<id>`, `aboutPage.assets.<id>` and
 * `aboutPage.literature.<id>`. Titles, authors and license names are data and
 * are shown as written.
 */

export interface ComponentSource {
  /** Key of the description in `aboutPage.components`. */
  id: string;
  /** The npm packages this entry covers; the first is the one named. */
  packages: readonly string[];
  /** As in the package's own `license` field (SPDX where it is SPDX). */
  license: string;
  /** Where the license text is, when it is not a standard SPDX license. */
  licenseUrl?: string;
}

export const COMPONENTS: readonly ComponentSource[] = [
  { id: "next", packages: ["next"], license: "MIT" },
  { id: "react", packages: ["react", "react-dom"], license: "MIT" },
  { id: "auth", packages: ["next-auth", "@auth/drizzle-adapter"], license: "ISC" },
  {
    id: "trpc",
    packages: ["@trpc/server", "@trpc/client", "@trpc/react-query"],
    license: "MIT",
  },
  { id: "reactQuery", packages: ["@tanstack/react-query"], license: "MIT" },
  { id: "superjson", packages: ["superjson"], license: "MIT" },
  { id: "zod", packages: ["zod"], license: "MIT" },
  { id: "env", packages: ["@t3-oss/env-nextjs"], license: "MIT" },
  { id: "drizzle", packages: ["drizzle-orm"], license: "Apache-2.0" },
  { id: "postgres", packages: ["postgres"], license: "Unlicense" },
  { id: "argon2", packages: ["argon2"], license: "MIT" },
  { id: "socketio", packages: ["socket.io", "socket.io-client"], license: "MIT" },
  { id: "redis", packages: ["redis", "@socket.io/redis-adapter"], license: "MIT" },
  { id: "nextIntl", packages: ["next-intl"], license: "MIT" },
  { id: "nextThemes", packages: ["next-themes"], license: "MIT" },
  { id: "classes", packages: ["tailwind-merge", "clsx"], license: "MIT" },
  { id: "dateFns", packages: ["date-fns"], license: "MIT" },
  { id: "chartjs", packages: ["chart.js"], license: "MIT" },
  {
    id: "gsap",
    packages: ["gsap"],
    license: "Standard 'no charge' license: https://gsap.com/standard-license.",
    licenseUrl: "https://gsap.com/standard-license",
  },
  { id: "pdfjs", packages: ["pdfjs-dist"], license: "Apache-2.0" },
  { id: "qrcode", packages: ["qrcode"], license: "MIT" },
  { id: "resend", packages: ["resend"], license: "MIT" },
  { id: "stripe", packages: ["stripe"], license: "MIT" },
  { id: "uploadthing", packages: ["uploadthing", "@uploadthing/react"], license: "MIT" },
  { id: "webPush", packages: ["web-push"], license: "MPL-2.0" },
  { id: "serverOnly", packages: ["server-only"], license: "MIT" },
  { id: "icons", packages: ["@phosphor-icons/react"], license: "MIT" },
  {
    id: "fonts",
    packages: [
      "@fontsource-variable/inter",
      "@fontsource-variable/source-serif-4",
      "@fontsource/ibm-plex-mono",
    ],
    license: "OFL-1.1",
  },
];

/** How a license string reads on the page: GSAP's own field is a sentence. */
export function licenseLabel(component: ComponentSource): string {
  return component.licenseUrl ? "GSAP Standard License" : component.license;
}

export interface AssetSource {
  /** Key of the description in `aboutPage.assets`. */
  id: string;
  name: string;
  license: string;
  url: string;
}

/** Content that is not code: illustration and map data. */
export const ASSETS: readonly AssetSource[] = [
  {
    id: "undraw",
    name: "unDraw — “AI personal assistant”",
    license: "unDraw License",
    url: "https://undraw.co/license",
  },
  {
    id: "openStreetMap",
    name: "OpenStreetMap",
    license: "ODbL — © OpenStreetMap contributors",
    url: "https://www.openstreetmap.org/copyright",
  },
  {
    id: "nominatim",
    name: "Nominatim",
    license: "ODbL — Nominatim Usage Policy",
    url: "https://operations.osmfoundation.org/policies/nominatim/",
  },
];

export interface LiteratureSource {
  /** Key of "where KAIROS uses it" in `aboutPage.literature`. */
  id: string;
  /** As listed in the thesis bibliography. */
  citation: string;
  url?: string;
}

/**
 * The works from the thesis bibliography that the code puts into practice,
 * each with the place it does so (the message key says where). Background
 * reading that no part of the code implements is left to the thesis.
 */
export const LITERATURE: readonly LiteratureSource[] = [
  {
    id: "react",
    citation:
      "Yao, S., Zhao, J., Yu, D. et al. (2023). ReAct: Synergizing Reasoning and Acting in Language Models. International Conference on Learning Representations.",
  },
  {
    id: "toolformer",
    citation:
      "Schick, T., Dwivedi-Yu, J., Dessì, R. et al. (2023). Toolformer: Language Models Can Teach Themselves to Use Tools.",
  },
  {
    id: "autogen",
    citation:
      "Wu, Q., Bansal, G., Zhang, J. et al. (2023). AutoGen: Enabling Next-Generation LLM Applications via Multi-Agent Conversation.",
  },
  {
    id: "rag",
    citation:
      "Lewis, P., Perez, E., Piktus, A. et al. (2020). Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks. Advances in Neural Information Processing Systems 33.",
  },
  {
    id: "rrf",
    citation:
      "Cormack, G. V., Clarke, C. L. A., Büttcher, S. (2009). Reciprocal Rank Fusion Outperforms Condorcet and Individual Rank Learning Methods. Proceedings of the 32nd International ACM SIGIR Conference, 758–759.",
  },
  {
    id: "hnsw",
    citation:
      "Malkov, Y. A., Yashunin, D. A. (2020). Efficient and Robust Approximate Nearest Neighbor Search Using Hierarchical Navigable Small World Graphs. IEEE Transactions on Pattern Analysis and Machine Intelligence, 42(4), 824–836.",
  },
  {
    id: "owaspLlm",
    citation: "OWASP Foundation (2025). Top 10 for Large Language Model Applications.",
  },
  {
    id: "rbac",
    citation:
      "Sandhu, R., Coyne, E., Feinstein, H., Youman, C. (1996). Role-Based Access Control Models. IEEE Computer, 29(2).",
  },
  {
    id: "argon2",
    citation:
      "Biryukov, A., Dinu, D., Khovratovich, D. (2016). Argon2: The Memory-Hard Function for Password Hashing and Other Applications. IEEE European Symposium on Security and Privacy.",
  },
  {
    id: "gcm",
    citation:
      "Dworkin, M. (2007). Recommendation for Block Cipher Modes of Operation: Galois/Counter Mode (GCM) and GMAC. NIST Special Publication 800-38D.",
  },
  {
    id: "pbkdf2",
    citation:
      "Moriarty, K., Kaliski, B., Rusch, A. (2017). PKCS #5: Password-Based Cryptography Specification Version 2.1, RFC 8018. Internet Engineering Task Force.",
  },
  {
    id: "jwt",
    citation:
      "Jones, M., Bradley, J., Sakimura, N. (2015). JSON Web Token (JWT), RFC 7519. Internet Engineering Task Force.",
  },
  {
    id: "oauth",
    citation:
      "Hardt, D. (2012). The OAuth 2.0 Authorization Framework, RFC 6749. Internet Engineering Task Force.",
  },
  {
    id: "gdpr",
    citation:
      "Регламент (ЕС) 2016/679 на Европейския парламент и на Съвета (Общ регламент за защита на данните).",
  },
  {
    id: "aiAct",
    citation:
      "Регламент (ЕС) 2024/1689 на Европейския парламент и на Съвета за определяне на хармонизирани правила относно изкуствения интелект (Акт за изкуствения интелект).",
  },
];
