"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { useDateFormat } from "~/hooks/useDateFormat";
import { useToast } from "~/components/providers/ToastProvider";
import { api } from "~/trpc/react";

/** Same limit the server enforces (`TASK_COMMENT_MAX_LENGTH` in the task router). */
const MAX_LENGTH = 2000;

const EYEBROW =
  "text-tui-ink3 text-[10.5px] font-medium tracking-[0.18em] uppercase";

/**
 * The comments on one task: the list, oldest first, and a box to add one.
 *
 * Comments existed only for the agents — the task planner could write them and
 * the concierge could read them — so whatever an agent said on a task was
 * invisible to the people on it. The box is not a nested `<form>` (it sits
 * inside the drawer's form); ⌘/Ctrl + Enter posts the comment and is kept from
 * reaching the drawer's own shortcut, which would save the task instead.
 */
export function TaskComments({ taskId }: { taskId: number }) {
  const t = useTranslations("projects.taskDrawer.comments");
  const toast = useToast();
  const utils = api.useUtils();
  const { formatDate } = useDateFormat();
  const inputId = useId();
  const [draft, setDraft] = useState("");

  const comments = api.task.listComments.useQuery(
    { taskId },
    { staleTime: 1000 * 30 },
  );

  const refresh = async () => {
    await Promise.all([
      utils.task.listComments.invalidate({ taskId }),
      utils.task.getActivityLog.invalidate({ taskId }),
    ]);
  };

  const fail = (error: { data?: { code?: string } | null }) => {
    toast.error(
      error.data?.code === "FORBIDDEN" ? t("forbidden") : t("failed"),
    );
  };

  const add = api.task.addComment.useMutation({
    onSuccess: async () => {
      setDraft("");
      await refresh();
    },
    onError: fail,
  });
  const remove = api.task.deleteComment.useMutation({
    onSuccess: refresh,
    onError: fail,
  });

  const text = draft.trim();
  const canPost =
    text.length > 0 && text.length <= MAX_LENGTH && !add.isPending;
  const post = () => {
    if (canPost) add.mutate({ taskId, content: text });
  };

  const list = comments.data ?? [];

  return (
    <div className="flex flex-col gap-2.5 pt-6">
      <label htmlFor={inputId} className={EYEBROW}>
        {t("label")}
      </label>

      {list.length > 0 ? (
        <ul className="border-tui-ink/10 m-0 flex list-none flex-col overflow-hidden rounded-md border p-0">
          {list.map((comment) => (
            <li
              key={comment.id}
              className="border-tui-ink/8 flex items-start gap-3 border-t px-3.5 py-2.5 first:border-t-0"
            >
              <span className="min-w-0 flex-1">
                <span className="text-tui-ink block text-[13px] font-medium">
                  {comment.author?.name ?? t("someone")}
                </span>
                <span className="text-tui-ink2 mt-0.5 block text-[13px] leading-[1.5] break-words whitespace-pre-wrap">
                  {comment.content}
                </span>
              </span>
              <span className="flex flex-none flex-col items-end gap-1">
                <time
                  dateTime={new Date(comment.createdAt).toISOString()}
                  className="text-tui-ink3 text-[11px]"
                >
                  {formatDate(comment.createdAt, "short")}
                </time>
                {comment.canDelete && (
                  <button
                    type="button"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate({ commentId: comment.id })}
                    className="text-tui-ink3 hover:text-tui-ink text-[11px] underline-offset-2 hover:underline disabled:opacity-50"
                  >
                    {t("delete")}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : comments.isLoading ? null : (
        <p className="text-tui-ink3 text-[13px]">{t("empty")}</p>
      )}

      <textarea
        id={inputId}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            post();
          }
        }}
        maxLength={MAX_LENGTH}
        rows={2}
        placeholder={t("placeholder")}
        className="border-tui-ink/10 bg-tui-ink/[0.03] text-tui-ink placeholder:text-tui-ink3 focus:border-tui-ink/25 w-full resize-y rounded-md border px-3 py-2 text-[13.5px] outline-none"
      />
      <div className="flex justify-end">
        <button
          type="button"
          disabled={!canPost}
          onClick={post}
          className="border-tui-ink/10 text-tui-ink hover:bg-tui-ink/[0.05] h-8 rounded-md border px-3 text-[13px] font-medium transition-colors disabled:opacity-50"
        >
          {add.isPending ? t("posting") : t("post")}
        </button>
      </div>
    </div>
  );
}
