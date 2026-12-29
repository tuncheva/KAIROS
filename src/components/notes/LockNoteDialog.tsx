"use client";

/**
 * Locking a note that already exists.
 *
 * The password is chosen here and sent once; the server hashes it, encrypts the
 * body under it, and never stores it. That means the same thing it means
 * everywhere else in this surface: forgetting it costs the note's contents, and
 * the recovery PIN is the only way back — so say so before the button, not
 * after.
 *
 * Kept as its own dialog rather than folded into the context menu because a
 * password typed into a menu item cannot be confirmed, revealed, or explained.
 *
 * The overlay, focus trap, Escape, scroll lock and exit all come from
 * `notesDialog` now; what is left here is the flow, which is unchanged.
 */

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { isNotePasswordRefusal, NOTE_PASSWORD_MIN_LENGTH } from "~/lib/notePassword";
import { KeyRound } from "~/components/ui/icons";

import { api } from "~/trpc/react";
import { useToast } from "~/components/providers/ToastProvider";

import {
  DIALOG_INPUT,
  DIALOG_PRIMARY,
  DIALOG_QUIET,
  DialogBlock,
  DialogError,
  DialogField,
  DialogPasswordField,
  NotesDialog,
} from "./notesDialog";
import { Badge } from "./notesUi";

import { PendingDot } from "~/components/ui/PendingDot";
export function LockNoteDialog({
  noteId,
  onClose,
  onSuccess,
}: {
  noteId: number;
  onClose: () => void;
  /** Handed the password so the session can keep reading the note it just encrypted. */
  onSuccess: (password: string) => void;
}) {
  const t = useTranslations("notes");
  const toast = useToast();

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");

  /* The warning under this form says the recovery PIN is the only way back. For
     a user who has never set one that sentence describes a door that is not
     there: the note becomes unrecoverable the moment it is encrypted, and
     nothing on screen said so. `hasResetPin` is what the dialog branches on —
     if there is no PIN, one is set here, in the same submit, before the note is
     encrypted at all. */
  const settings = api.settings.get.useQuery();
  const hasResetPin = settings.data?.hasResetPin ?? false;
  /* Until the query answers, neither branch is honest — so the button waits
     rather than showing the wrong warning for a frame. */
  const pinKnown = settings.isSuccess;

  const passwordRef = useRef<HTMLInputElement | null>(null);

  /* The server answers in English; what the user reads is decided here. */
  const refusal = (mutationError: unknown) =>
    setError(
      isNotePasswordRefusal(mutationError)
        ? t("password.tooShort", { min: NOTE_PASSWORD_MIN_LENGTH })
        : t("password.failed"),
    );

  const setResetPin = api.settings.updateResetPin.useMutation({
    onSuccess: () => {
      void settings.refetch();
      /* Only now is there a way back, so only now is it safe to encrypt. */
      setNotePassword.mutate({ noteId, password });
    },
    onError: refusal,
  });

  const setNotePassword = api.note.setPassword.useMutation({
    onSuccess: (_result, variables) => {
      toast.success(t("password.locked"));
      onSuccess(variables.password);
    },
    onError: refusal,
  });

  const isPending = setNotePassword.isPending || setResetPin.isPending;

  const submit = () => {
    if (!password || !confirmPassword) {
      setError(t("password.passwordRequired"));
      return;
    }
    if (password !== confirmPassword) {
      setError(t("password.passwordsMismatch"));
      return;
    }
    if (password.length < NOTE_PASSWORD_MIN_LENGTH) {
      setError(t("password.tooShort", { min: NOTE_PASSWORD_MIN_LENGTH }));
      return;
    }
    if (!hasResetPin) {
      if (!/^\d{4,}$/.test(pin)) {
        setError(t("password.pinTooShort"));
        return;
      }
      if (pin !== confirmPin) {
        setError(t("password.pinsMismatch"));
        return;
      }
      setError(null);
      /* The note is encrypted in this mutation's `onSuccess`, not here — a PIN
         that failed to save must not leave an unrecoverable note behind. */
      setResetPin.mutate({ pin, confirmPin });
      return;
    }
    setError(null);
    setNotePassword.mutate({ noteId, password });
  };

  return (
    <NotesDialog
      eyebrow={t("dialog.encryption")}
      title={t("password.protect")}
      subtitle={t("password.protectDesc")}
      onClose={onClose}
      onSubmit={submit}
      initialFocusRef={passwordRef}
      /* Which branch the user is in is a fact worth showing rather than
         inferring from whether two extra fields appeared. */
      footerNote={
        pinKnown ? (
          hasResetPin ? (
            <Badge tone="ok" icon={<KeyRound size={9} />}>
              {t("password.resetPin")}
            </Badge>
          ) : (
            <Badge tone="lock" icon={<KeyRound size={9} />}>
              {t("password.pinLabel")}
            </Badge>
          )
        ) : null
      }
      actions={({ close }) => (
        <>
          <button type="button" onClick={close} className={DIALOG_QUIET}>
            {t("common.cancel")}
          </button>
          <button type="submit" disabled={isPending || !pinKnown} className={DIALOG_PRIMARY}>
            {isPending && <PendingDot />}
            {isPending ? t("common.working") : t("actions.lock")}
          </button>
        </>
      )}
    >
      <DialogPasswordField
        id="notes-lock-password"
        label={t("password.newPassword")}
        value={password}
        onChange={(next) => {
          setPassword(next);
          setError(null);
        }}
        inputRef={passwordRef}
        numeric
      />
      <DialogPasswordField
        id="notes-lock-confirm"
        label={t("password.confirmPassword")}
        hint={false}
        value={confirmPassword}
        onChange={setConfirmPassword}
        numeric
      />

      {pinKnown && !hasResetPin ? (
        <DialogBlock tone="warning" title={t("password.noPinTitle")} reveal>
          <p className="mb-3">{t("password.noPinBody")}</p>
          <DialogField id="notes-lock-pin" label={t("password.pinLabel")}>
            <input
              id="notes-lock-pin"
              type="password"
              inputMode="numeric"
              value={pin}
              onChange={(event) => {
                setPin(event.target.value);
                setError(null);
              }}
              autoComplete="off"
              className={DIALOG_INPUT}
            />
          </DialogField>
          <DialogField id="notes-lock-pin-confirm" label={t("password.pinConfirmLabel")}>
            <input
              id="notes-lock-pin-confirm"
              type="password"
              inputMode="numeric"
              value={confirmPin}
              onChange={(event) => setConfirmPin(event.target.value)}
              autoComplete="off"
              className={DIALOG_INPUT}
            />
          </DialogField>
        </DialogBlock>
      ) : (
        <DialogBlock>{t("password.protectWarning")}</DialogBlock>
      )}

      {error && <DialogError>{error}</DialogError>}
    </NotesDialog>
  );
}
