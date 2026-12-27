'use client';

import React, { useState, useEffect, useRef } from 'react';
import { api } from '~/trpc/react';
import { useSession } from 'next-auth/react';
import { useUploadThing } from '~/lib/uploadthing';
import Image from 'next/image';
import { X, ImagePlus, MapPin, Calendar, Clock, ChevronDown } from "~/components/ui/icons.server";
import { useToast } from "~/components/providers/ToastProvider";
import { useTranslations } from "next-intl";
import { useRegionLabel } from "~/components/publish/useRegionLabel";
import {
  EventDetailFields,
  EMPTY_DETAILS,
  toEventDetailInput,
  type EventDetailValues,
} from "./EventDetailFields";
import type { CoverTheme, EventTopic } from "~/components/publish/feedData";

import { PendingDot } from "~/components/ui/PendingDot";
const MAX_EVENT_IMAGE_BYTES = 4 * 1024 * 1024;

const REGIONS = [
  { value: 'sofia', label: 'Sofia' },
  { value: 'plovdiv', label: 'Plovdiv' },
  { value: 'varna', label: 'Varna' },
  { value: 'burgas', label: 'Burgas' },
  { value: 'ruse', label: 'Ruse' },
  { value: 'stara_zagora', label: 'Stara Zagora' },
  { value: 'pleven', label: 'Pleven' },
  { value: 'sliven', label: 'Sliven' },
  { value: 'dobrich', label: 'Dobrich' },
  { value: 'shumen', label: 'Shumen' },
] as const;

interface EventData {
  id: number;
  title: string;
  description: string;
  eventDate: Date;
  endsAt: Date | null;
  region: string;
  venue: string | null;
  address: string | null;
  capacity: number | null;
  topic: EventTopic | null;
  coverTheme: CoverTheme | null;
  imageUrl: string | null;
  enableRsvp: boolean;
}

/** `2026-09-04`, in local time rather than UTC. */
function dayString(value: Date): string {
  const offset = value.getTimezoneOffset() * 60_000;
  return new Date(value.getTime() - offset).toISOString().slice(0, 10);
}

interface EditEventFormProps {
  event: EventData;
  onSuccess?: () => void;
  onClose?: () => void;
}

export const EditEventForm: React.FC<EditEventFormProps> = ({ event, onSuccess, onClose }) => {
  const { data: session } = useSession();
  const utils = api.useUtils();
  const toast = useToast();
  const t = useTranslations("publish");
  const regionLabel = useRegionLabel();
  const tAuth = useTranslations("auth");

  // Parse event date into date and time strings
  const eventDateTime = new Date(event.eventDate);
  const initialDate = eventDateTime.toISOString().split('T')[0] ?? '';
  const initialTime = eventDateTime.toTimeString().slice(0, 5);

  const [title, setTitle] = useState(event.title);
  const [description, setDescription] = useState(event.description);
  const [eventDate, setEventDate] = useState(initialDate);
  const [eventTime, setEventTime] = useState(initialTime);
  const [region, setRegion] = useState<string>(event.region);
  const [enableRsvp, setEnableRsvp] = useState(event.enableRsvp);
  const [sendReminders, setSendReminders] = useState(false);

  /* The columns an event grew: when it ends, where exactly, how many fit, and
     what kind of thing it is. All optional, all editable — which the edit form
     could not do for any of them before. */
  const [details, setDetails] = useState<EventDetailValues>(() => ({
    ...EMPTY_DETAILS,
    endTime: event.endsAt ? new Date(event.endsAt).toTimeString().slice(0, 5) : "",
    endDate:
      event.endsAt && dayString(new Date(event.endsAt)) !== dayString(new Date(event.eventDate))
        ? dayString(new Date(event.endsAt))
        : "",
    venue: event.venue ?? "",
    address: event.address ?? "",
    capacity: event.capacity !== null ? String(event.capacity) : "",
    topic: event.topic,
    coverTheme: event.coverTheme,
  }));

  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(event.imageUrl);
  const [isUploading, setIsUploading] = useState(false);
  const [removeCurrentImage, setRemoveCurrentImage] = useState(false);

  const { startUpload } = useUploadThing("imageUploader");

  useEffect(() => {
    if (!enableRsvp && sendReminders) {
      setSendReminders(false);
    }
  }, [enableRsvp, sendReminders]);

  const updateEvent = api.event.updateEvent.useMutation({
    onSuccess: () => {
      void utils.event.getFeed.invalidate();
      void utils.event.getById.invalidate({ eventId: event.id });
      toast.success(t('edit.success'));
      onSuccess?.();
    },
    onError: (error) => {
      console.error('Error updating event:', error);
      toast.error(error.message);
    },
  });

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // reset input so selecting the same file again triggers onChange
    e.target.value = "";

    if (!file.type.startsWith("image/")) {
      toast.error(t("validation.imageType"));
      return;
    }

    if (file.size > MAX_EVENT_IMAGE_BYTES) {
      toast.error(t("validation.imageSize"));
      return;
    }

    setImageFile(file);
    setRemoveCurrentImage(false);

    // Local preview only (do NOT store base64 in DB)
    const reader = new FileReader();
    reader.onload = () => {
      setImagePreview(reader.result as string);
    };
    reader.readAsDataURL(file);
  };

  const removeImage = () => {
    setImageFile(null);
    setImagePreview(null);
    setRemoveCurrentImage(true);

    // also reset file input so user can re-select same file immediately
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!session) {
      toast.error(t("validation.notLoggedIn"));
      return;
    }

    const combinedDateTime = eventDate && eventTime ? `${eventDate}T${eventTime}` : eventDate;

    if (!title.trim() || !description.trim() || !combinedDateTime || !region) {
      toast.info(t("validation.requiredFields"));
      return;
    }

    try {
      setIsUploading(true);
      let imageUrl: string | undefined | null = undefined;

      if (imageFile) {
        const uploadResult = await startUpload([imageFile]);
        imageUrl = uploadResult?.[0]?.url;

        if (!imageUrl) {
          toast.error(t("validation.uploadFailed"));
          return;
        }
      } else if (removeCurrentImage) {
        imageUrl = null;
      }

      const extra = toEventDetailInput(details, eventDate);

      updateEvent.mutate({
        eventId: event.id,
        title: title.trim(),
        description: description.trim(),
        eventDate: new Date(combinedDateTime),
        region: region as "sofia" | "plovdiv" | "varna" | "burgas" | "ruse" | "stara_zagora" | "pleven" | "sliven" | "dobrich" | "shumen",
        ...(imageUrl !== undefined ? { imageUrl } : {}),
        enableRsvp,
        sendReminders: enableRsvp ? sendReminders : false,
        endsAt: extra.endsAt,
        venue: extra.venue,
        address: extra.address,
        capacity: extra.capacity,
        topic: extra.topic,
        coverTheme: extra.coverTheme,
      });
    } catch (error) {
      toast.error(t("validation.uploadError"));
      console.error(error);
    } finally {
      setIsUploading(false);
    }
  };

  if (!session) {
    return (
      <div className="p-6 text-center">
        <p className="text-sm text-fg-secondary">{tAuth("signIn")} {t("edit.toEdit")}</p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col max-h-[90dvh]">
      {/* Modal Header */}
      <div className="px-6 py-4 border-b border-border-medium flex items-center justify-between shrink-0">
        <h2 className="text-lg font-display font-normal text-fg-primary tracking-tight">{t("edit.title")}</h2>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="kairos-tap text-accent-primary/60 hover:text-accent-primary transition-colors rounded-full p-1.5 hover:bg-accent-primary/5"
          >
            <X size={20} />
          </button>
        )}
      </div>

      {/* Modal Body — scrollable */}
      <div className="px-6 py-5 space-y-5 overflow-y-auto flex-1">
        {/* Event Title */}
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={t("titlePlaceholder")}
          maxLength={256}
          className="w-full text-xl sm:text-2xl font-normal font-display text-fg-primary placeholder:text-fg-tertiary border-none focus:ring-0 px-0 bg-transparent"
          disabled={updateEvent.isPending || isUploading}
          required
        />

        {/* Fields */}
        <div className="space-y-3">
          {/* Region */}
          <div>
            <label className="block text-[10px] font-bold text-fg-tertiary uppercase tracking-[0.15em] mb-1.5">
              <MapPin className="inline mr-1 text-accent-primary" size={10} />
              {t("region")}
            </label>
            <div className="relative">
              <MapPin
                size={14}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-accent-primary pointer-events-none"
              />
              <select
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                className="w-full pl-8 pr-8 py-2.5 bg-bg-secondary rounded-md text-sm text-fg-primary dark:border-accent-primary/20 border border-border-medium focus:outline-none focus:ring-1 focus:ring-accent-primary/40 focus:border-accent-primary appearance-none cursor-pointer transition-all"
                disabled={updateEvent.isPending || isUploading}
                required
              >
                {REGIONS.map((r) => (
                  <option key={r.value} value={r.value} className="bg-bg-elevated text-fg-primary">
                    {regionLabel(r.value)}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={14}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-accent-primary pointer-events-none"
              />
            </div>
          </div>

          {/* Date & Time grid. Stacked on a phone: a column of a 320–375px
              dialog left a native date field ~80px, less than it needs to
              show a date at the 16px touch screens are raised to. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex items-center gap-2.5 bg-bg-secondary rounded-xl p-3 border dark:border-accent-primary/20 border-border-medium focus-within:border-accent-primary focus-within:ring-1 focus-within:ring-accent-primary/40 transition-all">
              <Calendar size={16} className="text-accent-primary shrink-0" />
              <input
                type="date"
                value={eventDate}
                onChange={(e) => setEventDate(e.target.value)}
                className="w-full bg-transparent border-none focus:ring-0 text-sm placeholder:text-fg-tertiary text-fg-primary dark:[color-scheme:dark]"
                disabled={updateEvent.isPending || isUploading}
                required
              />
            </div>
            <div className="flex items-center gap-2.5 bg-bg-secondary rounded-xl p-3 border dark:border-accent-primary/20 border-border-medium focus-within:border-accent-primary focus-within:ring-1 focus-within:ring-accent-primary/40 transition-all">
              <Clock size={16} className="text-accent-primary shrink-0" />
              <input
                type="time"
                value={eventTime}
                onChange={(e) => setEventTime(e.target.value)}
                className="w-full bg-transparent border-none focus:ring-0 text-sm placeholder:text-fg-tertiary text-fg-primary dark:[color-scheme:dark]"
                disabled={updateEvent.isPending || isUploading}
              />
            </div>
          </div>

          {/* Description */}
          <div className="bg-bg-secondary rounded-xl p-3 border dark:border-accent-primary/20 border-border-medium focus-within:border-accent-primary focus-within:ring-1 focus-within:ring-accent-primary/40 transition-all">
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("descriptionPlaceholder")}
              rows={3}
              className="w-full bg-transparent border-none focus:ring-0 text-sm resize-none placeholder:text-fg-tertiary text-fg-primary leading-relaxed"
              disabled={updateEvent.isPending || isUploading}
              required
            />
          </div>

          <EventDetailFields
            values={details}
            onChange={setDetails}
            disabled={updateEvent.isPending || isUploading}
            showCoHosts={false}
          />
        </div>

        {/* Image upload */}
        {imagePreview && (
          <div className="relative rounded-xl overflow-hidden">
            <Image
              src={imagePreview}
              alt={t("preview")}
              width={800}
              height={400}
              className="w-full aspect-video object-cover"
            />
            <button
              type="button"
              onClick={removeImage}
              className="kairos-tap absolute top-2 right-2 p-1.5 bg-black/60 text-white rounded-full hover:bg-black/80 transition-colors"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Toggles */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={enableRsvp}
              onChange={(e) => setEnableRsvp(e.target.checked)}
              className="w-3.5 h-3.5 rounded-sm bg-bg-tertiary text-accent-primary focus:ring-accent-primary/30 cursor-pointer border-accent-primary/20"
            />
            <span className="text-xs text-fg-secondary">{t("enableRsvp")}</span>
          </label>
          {enableRsvp && (
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={sendReminders}
                onChange={(e) => setSendReminders(e.target.checked)}
                className="w-3.5 h-3.5 rounded-sm bg-bg-tertiary text-accent-primary focus:ring-accent-primary/30 cursor-pointer border-accent-primary/20"
              />
              <span className="text-xs text-fg-secondary">{t("sendReminders")}</span>
            </label>
          )}
        </div>
      </div>

      {/* Modal Footer */}
      <div className="px-6 py-4 bg-bg-surface border-t border-border-medium flex items-center justify-between shrink-0">
        <div className="flex gap-2">
          <label className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-accent-primary hover:bg-accent-primary/5 transition-all cursor-pointer group">
            <ImagePlus size={16} className="text-accent-primary" />
            <span className="text-xs font-semibold">{imagePreview ? t("edit.replace") : t("media")}</span>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={handleImageChange}
              className="hidden"
              disabled={updateEvent.isPending || isUploading}
            />
          </label>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2.5 rounded-md font-semibold text-sm text-fg-secondary hover:text-fg-primary hover:bg-bg-secondary transition-all"
          >
            {t("edit.cancel")}
          </button>
          <button
            type="submit"
            disabled={updateEvent.isPending || isUploading || !title.trim() || !description.trim() || !eventDate || !region}
            className="bg-accent-primary hover:bg-accent-hover text-on-accent px-7 py-2.5 rounded-md font-semibold text-sm hover:scale-[1.02] active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:scale-100 flex items-center justify-center gap-2"
          >
            {isUploading || updateEvent.isPending ? (
              <>
                <PendingDot />
                {isUploading ? t("uploading") : t("edit.saving")}
              </>
            ) : (
              t("edit.saveChanges")
            )}
          </button>
        </div>
      </div>
    </form>
  );
};
