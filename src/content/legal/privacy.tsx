import Link from "next/link";
import type { ReactNode } from "react";
import type { LegalSection } from "~/components/marketing/LegalPage";
import { aiProcessors, currentAiSetup, type AiProcessor, type AiSetup } from "~/content/aiSetup";
import { currentAuthor } from "~/content/author";
import { FREE_ENTITLEMENTS } from "~/lib/entitlements";

/**
 * The privacy policy, as prose in the repo rather than in the i18n message files.
 *
 * Two deliberate choices:
 *
 * 1. English only. Legal text has one authoritative wording; machine-translating it
 *    into the other four locales would produce four documents nobody has reviewed
 *    and that we could not stand behind. The `staticPages` keys are untouched — the
 *    only translated string on the page is the "back to home" link.
 *
 * 2. Every claim below is drawn from what the code actually does — the Drizzle
 *    schemas under `src/server/db/schemas`, the export route, the account-deletion
 *    flow, the cookies actually set. What is configuration rather than code — the
 *    contact address and the model providers — is read from the environment
 *    (`PrivacyFacts`), so the policy names whatever this deployment uses. Where
 *    behaviour is surprising, the document says so rather than smoothing it over:
 *    the deletion cascade reaching organizations you created, and the export
 *    covering less than a portability request, are both stated plainly.
 *
 * Keep it that way. If a statement here and the code disagree, one of them is a
 * bug, and it is usually not the policy that should change first.
 */

/**
 * The facts the policy states that are configuration rather than code: who to
 * write to, and which model providers this installation sends data to. Each is
 * read from the environment (see `privacyFactsFromEnv`), so a deployment that
 * changes provider gets a policy that names the new one instead of a page that
 * keeps naming the old.
 */
export interface PrivacyFacts {
    /** Where requests go. Null renders a neutral line instead of an address. */
    contactEmail: string | null;
    ai: AiSetup;
    /** How long the Free plan keeps assistant messages; null for indefinitely. */
    freeHistoryDays: number | null;
}

/**
 * Session lifetime: `SESSION_MAX_AGE_SECONDS` in `~/server/auth/config`, which
 * cannot be imported here (it is server-only).
 * tests/pages/privacyPolicyFacts.test.tsx fails if the two drift apart.
 */
export const SESSION_MAX_AGE_DAYS = 14;

function Bullets({ items }: { items: ReactNode[] }) {
    return (
        <ul className="flex flex-col gap-2.5 text-[17px] leading-[1.65]">
            {items.map((item, i) => (
                <li key={i} className="flex gap-3">
                    <span aria-hidden className="mt-[13px] h-px w-3 shrink-0 bg-white/25" />
                    <span>{item}</span>
                </li>
            ))}
        </ul>
    );
}

const settingsLink = (
    <Link href="/settings" className="k-nav text-fg-primary">
        your settings
    </Link>
);

const strong = (text: string) => <strong className="font-semibold text-fg-primary">{text}</strong>;

/** "write to <address>", or a neutral stand-in when no address is configured. */
function writeTo(email: string | null): ReactNode {
    return email ? (
        <>
            write to{" "}
            <a href={`mailto:${email}`} className="k-nav text-fg-primary">
                {email}
            </a>
        </>
    ) : (
        <>write to the person who runs this installation of Kairos</>
    );
}

/** "Google (Gemini API)" — the processor as the policy names it. */
function processorName(p: AiProcessor): ReactNode {
    return (
        <>
            {strong(p.name)}
            {p.service ? ` (${p.service})` : null}
        </>
    );
}

function joinNodes(nodes: ReactNode[]): ReactNode {
    return nodes.map((node, i) => (
        <span key={i}>
            {i > 0 ? (i === nodes.length - 1 ? " and " : ", ") : null}
            {node}
        </span>
    ));
}

function termsLink(p: AiProcessor): ReactNode {
    return p.termsUrl ? (
        <a href={p.termsUrl} className="k-nav text-fg-primary" rel="noreferrer">
            {p.name}&apos;s terms for this API
        </a>
    ) : (
        <>{p.name}&apos;s own terms</>
    );
}

/** The paragraphs of "AI features" that depend on which provider is configured. */
function aiProviderParagraphs(facts: PrivacyFacts): ReactNode {
    const { chat, backup, embeddings, unreadable } = facts.ai;

    if (!chat) {
        return (
            <p>
                {unreadable
                    ? "The language-model provider of this installation is misconfigured, so the assistant cannot reach one and none of your data is sent to a model provider."
                    : "This installation has no language-model provider configured, so the AI features are off and none of your data is sent to a model provider."}{" "}
                If that changes, this section will name the provider that receives it.
            </p>
        );
    }

    return (
        <>
            <p>
                To generate a reply we send the relevant part of your prompt and the surrounding
                context to {processorName(chat.processor)}, which runs the language models behind
                these features
                {backup && backup.processor.host !== chat.processor.host ? (
                    <>
                        {" "}
                        — and, only when it cannot answer, to {processorName(backup.processor)}
                    </>
                ) : null}
                . We send only what the request needs — the conversation in front of you and the
                records it refers to — never your password hash, your tokens, or content from
                workspaces you are not a member of. Kairos does not use your content to train models
                itself; what the provider may do with what it receives is governed by{" "}
                {termsLink(chat.processor)}
                {backup && backup.processor.host !== chat.processor.host ? (
                    <> and {termsLink(backup.processor)}</>
                ) : null}
                .
            </p>
            <p>
                We also generate embeddings — numeric representations of your text — so the
                assistant can find relevant notes, tasks and documents.{" "}
                {embeddings ? (
                    <>
                        The text is sent to {processorName(embeddings.processor)} to compute them, and
                        they are stored in our own database alongside the content they describe.
                    </>
                ) : (
                    <>
                        This installation has no embedding model configured, so none are computed and
                        search falls back to matching words.
                    </>
                )}
            </p>
        </>
    );
}

function buildSections(facts: PrivacyFacts): LegalSection[] {
    const writeToUs = writeTo(facts.contactEmail);
    return [
    {
        id: "who-we-are",
        heading: "Who we are",
        body: (
            <>
                <p>
                    Kairos is a workspace for planning work with a team and publishing the events that
                    come out of it. This policy covers the Kairos web application at
                    kairosonline.net and the accounts, organizations, and content inside it.
                </p>
                <p>
                    Kairos is built and operated by an individual developer in Bulgaria as an
                    independent project, not by a registered company. That person is the data
                    controller for everything described here; to reach them, {writeToUs}. Because
                    Kairos is neither a public authority nor an organisation whose core activity is
                    large-scale monitoring or processing of special-category data, no data protection
                    officer is appointed; requests are answered by the person who runs the service.
                </p>
            </>
        ),
    },
    {
        id: "account-data",
        heading: "The data you give us to have an account",
        body: (
            <>
                <p>When you create an account we store:</p>
                <Bullets
                    items={[
                        "Your name, email address, and whether that address has been verified.",
                        "Your profile picture and bio, if you add them.",
                        "If you signed up with a password: a hash of it, never the password itself. Password reset codes are stored hashed the same way, alongside the hint you chose.",
                        "Security state that keeps the account yours — failed sign-in counts and lockout timestamps.",
                        "Your preferences: language, timezone, date format, theme, and accent colour.",
                    ]}
                />
                <p>
                    We use this to authenticate you, to show you the product in the language and shape
                    you asked for, and to protect the account against someone else trying to get into
                    it.
                </p>
            </>
        ),
    },
    {
        // Linked from every invitation email — the Art. 14 notice for someone whose
        // address we got from somebody else. Keep it in step with
        // `~/server/orgs/invitePolicy` and docs/invite-email-legal-research-2026-10-08.md.
        id: "invitations",
        heading: "If you received a Kairos invitation",
        body: (
            <>
                <p>
                    Someone who belongs to a Kairos workspace typed your email address into an
                    invitation, so that you could join that workspace. That is where we got your
                    address: from them, not from a list, a purchase, or your contacts. The email
                    names who invited you.
                </p>
                <p>For that invitation we store:</p>
                <Bullets
                    items={[
                        "Your email address, the workspace, who invited you, and the role and permissions they offered.",
                        "A hash of the link in the email — never the link itself — and when it expires, seven days after it was sent.",
                        "How many times the invitation was sent. The person who invited you can resend it at most twice, a day apart. We never send reminders on our own.",
                    ]}
                />
                <p>
                    We do this on the basis of legitimate interest (GDPR Art. 6(1)(f)): the person
                    inviting you needs a way to give you access, and a single email that you can
                    ignore is the least intrusive way to do it. The invitation contains no
                    advertising.
                </p>
                <p>
                    If you do nothing, nothing happens. An invitation that was not accepted — expired,
                    declined, or withdrawn — is deleted, with your address, within 30 days after it
                    ends. If you accept, the address becomes part of your account and is handled as
                    described above.
                </p>
                <p>
                    Every invitation email has a link saying &ldquo;Don&apos;t send me Kairos
                    invitations again&rdquo;. Following it withdraws any pending invitations to your
                    address and stops all future ones. To remember that, we keep a keyed hash of your
                    address — a value that recognises it again but cannot be turned back into it —
                    for as long as the objection stands. The person who invited you is not told that
                    you opted out. To reverse it, {writeToUs} from that address.
                </p>
                <p>
                    When someone types your address into an invitation, they see your name and
                    picture only if you already share a workspace with them, or if you have turned on
                    &ldquo;Let people find me by email&rdquo; in {settingsLink}. Otherwise they see
                    the same thing whether or not you have an account.
                </p>
                <p>
                    You have the rights described under &ldquo;Your rights over your data&rdquo;
                    below, including to object, and you can complain to the Bulgarian Commission for
                    Personal Data Protection (КЗЛД, cpdp.bg).
                </p>
            </>
        ),
    },
    {
        id: "content-data",
        heading: "The data you create in the product",
        body: (
            <>
                <p>
                    Almost everything else we hold is content you or your collaborators chose to put
                    into Kairos:
                </p>
                <Bullets
                    items={[
                        "Organizations and their members, roles, invitations, and join codes.",
                        "Projects and the people you share them with.",
                        "Tasks, their comments, and an activity log recording who changed what and when.",
                        "Notebooks, sticky notes, and the shares you create for them.",
                        "Events, along with RSVPs, comments, and likes.",
                        "Direct conversations and the messages in them.",
                        "Notifications generated for you, and files you upload.",
                    ]}
                />
                <p>
                    This content is visible to the people you share it with — collaborators on a
                    project, members of an organization, the recipient of a direct message. Who can see
                    what is decided by those memberships and shares, not by us.
                </p>
            </>
        ),
    },
    {
        id: "ai-features",
        heading: "AI features",
        body: (
            <>
                <p>
                    Kairos has assistant and agent features. When you use them we store your
                    conversations and the assistant&apos;s replies, any notes the assistant keeps about
                    your preferences so it stays useful between sessions, any schedules you asked it to
                    run, and the findings it surfaces to you.
                </p>
                <p>
                    Agents that can change your data — planning tasks, filing notes, publishing events,
                    administering an organization — write a record of every proposed change and every
                    applied change. That audit trail exists so you can see exactly what an agent did on
                    your behalf, and undo it.
                </p>
                {aiProviderParagraphs(facts)}
                <p>
                    You can generate API keys and register webhooks to reach Kairos from your own tools.
                    We store those keys hashed, and we log webhook delivery attempts and their responses
                    so you can debug them.
                </p>
            </>
        ),
    },
    {
        id: "signing-in",
        heading: "Signing in and connecting other services",
        body: (
            <>
                <p>
                    If you sign in through an identity provider instead of a password, we store the
                    identifiers and tokens that provider returns so we can recognise you next time. We
                    do not receive your password for that service.
                </p>
                <p>
                    Once you are signed in, what keeps you signed in is a signed session token (a JSON
                    Web Token) in an HTTP-only cookie in your browser. Kairos keeps no list of sessions
                    on its server: the token itself is the session. It is valid for up to{" "}
                    {SESSION_MAX_AGE_DAYS} days at a time and is renewed while you use Kairos; signing
                    out removes it from that browser. Resetting your password ends every session at
                    once, on every device, and so does deleting your account.
                </p>
                <p>
                    Separately, you can connect a calendar so Kairos can show your real schedule
                    alongside your work. Connecting one stores an access and refresh token for that
                    account, encrypted at rest, plus the events Kairos reads from it. The tokens are
                    scoped to your calendar and nothing else, the connection is listed in{" "}
                    {settingsLink} with the account it belongs to, and disconnecting it there deletes
                    the tokens and the imported events.
                </p>
            </>
        ),
    },
    {
        id: "cookies",
        heading: "Cookies and local storage",
        body: (
            <>
                <p>The cookies Kairos sets are all functional:</p>
                <Bullets
                    items={[
                        "The sign-in cookies of Auth.js, the library Kairos signs you in with: the session token described above, and short-lived ones that protect sign-in against forgery and remember which page to return you to.",
                        <>
                            <code className="font-mono text-[15px]">kairos.accounts</code> — remembers
                            the accounts you switch between on this device, so you can move between
                            them without signing in again. Server-signed, HTTP-only, and it expires
                            after 30 days.
                        </>,
                        <>
                            <code className="font-mono text-[15px]">NEXT_LOCALE</code> — the language
                            you picked, so the next page loads in it. It lasts a year.
                        </>,
                    ]}
                />
                <p>
                    A few display preferences — light or dark theme, accent colour, whether you have
                    seen the intro, where you like the notification panel and the assistant&apos;s
                    button, how your notes are sorted — are kept in your browser&apos;s local storage
                    rather than in a cookie, and so are drafts you have not sent or saved yet: chat
                    messages and new events. They never leave your device until you send or save
                    them.
                </p>
                <p>
                    We do not set advertising cookies, and we do not run third-party analytics or
                    tracking scripts. Fonts are served from Kairos itself rather than a font CDN, so
                    browsing the product does not disclose your visit to a font provider. That is why
                    you are not being asked to accept a cookie banner. If that ever changes, this
                    section changes with it and we will ask for your consent first.
                </p>
            </>
        ),
    },
    {
        id: "your-controls",
        heading: "Your privacy controls",
        body: (
            <>
                <p>In {settingsLink} you can turn these on or off at any time:</p>
                <Bullets
                    items={[
                        "Profile visibility — whether other people in the product can see your profile, and who counts as “other people”: everyone, your organization, or only people you share work with.",
                        "Online status — whether others can see when you are active.",
                        "Activity tracking — off by default.",
                        "Product data collection — off by default.",
                    ]}
                />
                <p>
                    The last two are off unless you switch them on, and switching them off again stops
                    the collection from that moment. You can also manage your notification preferences
                    in the same place.
                </p>
            </>
        ),
    },
    {
        id: "processors",
        heading: "Who else processes your data",
        body: (
            <>
                <p>
                    We use a small set of service providers to run Kairos. They act on our instructions,
                    under their own published data processing terms, and only for the purposes below:
                </p>
                <Bullets
                    items={[
                        <>
                            <strong className="font-semibold text-fg-primary">Supabase</strong> —
                            managed Postgres, hosted in the European Union (Ireland). This holds
                            everything described above.
                        </>,
                        <>
                            <strong className="font-semibold text-fg-primary">UploadThing</strong> —
                            storage for the files and images you upload.
                        </>,
                        <>
                            <strong className="font-semibold text-fg-primary">Resend</strong> —
                            transactional email: address verification, password resets, and the
                            notifications you asked to receive by mail.
                        </>,
                        ...aiProcessors(facts.ai).map((p) => (
                            <>
                                {processorName(p)} — language-model inference
                                {facts.ai.embeddings?.processor.host === p.host
                                    ? " and embeddings"
                                    : ""}{" "}
                                for the AI features described above.
                            </>
                        )),
                        <>
                            <strong className="font-semibold text-fg-primary">Stripe</strong> —
                            payments, if you buy a paid plan. You enter your card details on
                            Stripe&apos;s own checkout page, never in Kairos; we give Stripe your email
                            address to open the customer record, and keep only Stripe&apos;s customer
                            and subscription identifiers, your plan and when it renews.
                        </>,
                        <>
                            <strong className="font-semibold text-fg-primary">
                                Our own realtime server
                            </strong>{" "}
                            — delivers live updates and presence inside the product. It runs on our
                            infrastructure, not a third party&apos;s.
                        </>,
                        <>
                            <strong className="font-semibold text-fg-primary">
                                Your browser&apos;s push service
                            </strong>{" "}
                            — if you turn on push notifications, they travel through the push
                            service of the company that makes your browser. We store the address and
                            keys your browser issues for that, and delete them when you turn push off.
                        </>,
                    ]}
                />
                <p>
                    An event page can show where the event is on an OpenStreetMap map. The map is not
                    loaded until you press &ldquo;Show map&rdquo;; only then does your browser contact
                    the OpenStreetMap Foundation, which receives your IP address and the area shown.
                    To place the pin, Kairos sends an event&apos;s published venue and address — never
                    anything about you — to OpenStreetMap&apos;s Nominatim service once, when the event
                    is saved. The &ldquo;Open in Google Maps&rdquo; link sends nothing to Google unless
                    you click it.
                </p>
            </>
        ),
    },
    {
        id: "retention",
        heading: "How long we keep it",
        body: (
            <>
                <p>
                    We keep your data for as long as your account is open. Content you create stays
                    until you or a collaborator with permission deletes it; account data, security
                    state, agent audit trails and webhook delivery logs stay until you close your
                    account, and are removed with it.
                </p>
                <p>
                    {facts.freeHistoryDays === null ? (
                        <>Assistant conversations are kept for as long as your account is open.</>
                    ) : (
                        <>
                            On the Free plan, assistant messages older than {facts.freeHistoryDays}{" "}
                            days are deleted, except those in your most recent conversation. The
                            conversations themselves stay in your list, with any summary already made
                            of them. On Pro and Team, assistant conversations are kept for as long as
                            your account is open.
                        </>
                    )}
                </p>
                <p>
                    Invitations that were never accepted are deleted, address included, within 30
                    days after they expire, are declined, or are withdrawn — see &ldquo;If you
                    received a Kairos invitation&rdquo; above.
                </p>
                <p>
                    Closing your account from the security section of {settingsLink} deletes it
                    immediately, and the deletion reaches further than most:
                </p>
                <Bullets
                    items={[
                        "Your profile, preferences, sign-in methods, API keys, assistant conversations and connected calendars are deleted, and you are signed out on every device.",
                        <>
                            The files you uploaded — documents, your profile picture and files you
                            attached in the assistant chat — are deleted from our file storage provider
                            (UploadThing) along with their records. Should the provider fail to delete
                            some, they are logged and removed by hand; files uploaded before December
                            2026 that the account has no record of may remain, and {writeToUs} to have
                            them removed.
                        </>,
                        <>
                            <strong className="font-semibold text-fg-primary">
                                Any organization you created is deleted too
                            </strong>{" "}
                            — along with the projects, tasks and content inside it, including work
                            contributed by its other members. If you share an organization with people
                            who need to keep it, transfer it or hand over ownership before you close
                            your account.
                        </>,
                        "Where an item belongs to someone else, your identity is detached from it rather than the item being destroyed: tasks you created or were assigned inside someone else's project survive without you on them, and messages you sent in a direct conversation remain visible to the person you sent them to, no longer linked to an account.",
                    ]}
                />
                <p>
                    Backups taken by our database provider may retain deleted rows for a short period
                    before they roll off, in line with that provider&apos;s backup schedule. We do not
                    restore backups to recover data a user has deleted.
                </p>
            </>
        ),
    },
    {
        id: "your-rights",
        heading: "Your rights over your data",
        body: (
            <>
                <p>
                    If you are in the EU or the UK, data protection law gives you the right to access
                    your data, correct it, delete it, take it elsewhere, restrict how we use it, and
                    object to particular uses. Two of these are built into the product and need no
                    request:
                </p>
                <Bullets
                    items={[
                        "Export — download your tasks, notes and events from your settings, as CSV, Markdown, or an ICS calendar file.",
                        "Deletion — close your account and delete your data from the security section of your settings.",
                    ]}
                />
                <p>
                    The built-in export is narrower than a full access or portability request: it covers
                    tasks, notes and events, not your profile, direct messages, organization
                    memberships, or assistant conversations. So if you want everything, ask:{" "}
                    {writeToUs} and we will assemble the rest by hand and send it to you in a structured,
                    machine-readable file. That is free, and it does not depend on what you pay for
                    Kairos.
                </p>
                <p>
                    We answer requests within one month of receiving them. If a request is unusually
                    complex we may extend that by up to two further months, and we will tell you inside
                    the first month if we need to. To protect your account we may first need to confirm
                    that the request comes from you.
                </p>
                <p>
                    If you think we have handled your data badly, please tell us first — it is usually
                    the fastest way to fix it. You also have the right to complain to a supervisory
                    authority. Ours is the Bulgarian Commission for Personal Data Protection (Комисия
                    за защита на личните данни), 2 Prof. Tsvetan Lazarov Blvd, Sofia 1592, cpdp.bg. If
                    you live elsewhere in the EU you may complain to the authority where you live
                    instead.
                </p>
            </>
        ),
    },
    {
        id: "legal-basis",
        heading: "Why we are allowed to process it",
        body: (
            <>
                <p>
                    Each thing we do with your data rests on one of these grounds:
                </p>
                <Bullets
                    items={[
                        "Performance of a contract — your account, your content, the collaboration features, and the AI features you choose to use. These are the service you asked for; without this data there is no product to deliver.",
                        "Legitimate interests — keeping accounts from being taken over, and keeping records of what changed and who changed it. This covers failed sign-in counts, lockouts, activity logs and agent audit trails. We keep it to the minimum that serves the purpose.",
                        "Consent — optional features that are off until you switch them on, namely activity tracking and product data collection, and any email you opt into. You can withdraw consent at any time in your settings; withdrawing it does not affect what was lawfully processed before.",
                        "Legal obligation — where we have to keep or disclose something to comply with the law.",
                    ]}
                />
            </>
        ),
    },
    {
        id: "transfers",
        heading: "Where your data goes",
        body: (
            <p>
                The database that holds your account and your content is hosted in the European Union.
                Some of the providers listed above may process data outside the European Economic Area
                in the course of their service —{" "}
                {joinNodes([
                    ...aiProcessors(facts.ai)
                        .filter((p) => p.mayLeaveEea)
                        .map((p) => <>{p.name} for model inference</>),
                    <>UploadThing for file storage</>,
                    <>Resend for outgoing email</>,
                    <>Stripe for payments</>,
                ])}
                . Those transfers rely on the safeguards in each provider&apos;s data processing
                terms, such as the European Commission&apos;s Standard Contractual Clauses, together
                with the technical measures described here: encryption in transit throughout, and
                encryption at rest for credentials and connected-service tokens.
            </p>
        ),
    },
    {
        id: "children",
        heading: "Children",
        body: (
            <p>
                Kairos is built for teams at work and is not aimed at children. You must be at least 14
                to have an account, which is the age at which Bulgarian law lets someone consent to a
                service like this one on their own. If we learn that an account belongs to someone
                younger, we delete the account and its content without asking for anything further. If
                you believe a child has an account here, {writeToUs} and we will act on it.
            </p>
        ),
    },
    {
        id: "changes",
        heading: "Changes to this policy",
        body: (
            <p>
                When this policy changes we update the date at the top of the page. If a change affects
                how we use your data — a new processor, a new purpose, a shorter or longer retention
                period — we will tell you in the product and by email at least 14 days before it takes
                effect, so you have time to read it and, if you disagree, to export your data and close
                your account. Changes that merely clarify wording take effect when published.
            </p>
        ),
    },
];
}

/** The facts of this deployment, from its environment. */
export function privacyFactsFromEnv(): PrivacyFacts {
    return {
        contactEmail: currentAuthor().email,
        ai: currentAiSetup(),
        freeHistoryDays: FREE_ENTITLEMENTS.historyDays,
    };
}

/** The policy for a given set of facts. */
export function buildPrivacyPolicy(facts: PrivacyFacts) {
    return {
        lastUpdated: "27 December 2026",
        intro: (
            <>
                <p>
                    This page explains what Kairos collects, why, who else touches it, and what you can
                    do about it. It is written as a description of the system rather than as
                    boilerplate: every statement below describes what the product actually does today,
                    including the parts that are awkward to admit.
                </p>
                <p>
                    If something here is unclear, or you want data we have not made downloadable,{" "}
                    {writeTo(facts.contactEmail)} and a person will answer.
                </p>
            </>
        ),
        sections: buildSections(facts),
    };
}

export const privacyPolicy = buildPrivacyPolicy(privacyFactsFromEnv());
