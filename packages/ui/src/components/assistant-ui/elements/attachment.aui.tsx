"use client";

import { InputGroupButton } from "@harness-ui/ui/components/input-group";
import { useState, type FC } from "react";
import { XIcon, PlusIcon, FileTextIcon, FileWarningIcon } from "lucide-react";
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
} from "@assistant-ui/react";
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogTrigger,
} from "@harness-ui/ui/components/dialog";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@harness-ui/ui/components/attachment";
import { Spinner } from "@harness-ui/ui/components/spinner";
import { useAttachmentState } from "./attachment-state";
import { cn } from "@harness-ui/ui/lib/utils";

const AttachmentPreview: FC<{ src: string; name: string }> = ({ src, name }) => {
  const [isLoaded, setIsLoaded] = useState(false);
  return (
    <img
      src={src}
      alt={`Preview of ${name}`}
      className={cn(
        "block h-auto max-h-[80vh] w-auto max-w-full rounded-sm object-contain transition-opacity duration-300 motion-reduce:transition-none",
        isLoaded ? "opacity-100" : "opacity-0",
      )}
      onLoad={() => setIsLoaded(true)}
    />
  );
};

// Edited: shadcn.io's Attachment (ui/attachment, its States and Image demos) in place of assistant-ui's tile: an
// icon or the image's thumbnail, its name, its state or type in words, and Remove in the composer. Uploading shows
// the Spinner, a failure the destructive look and its message; an image opens its preview (AttachmentTrigger).
const AttachmentUI: FC = () => {
  const { isComposer, src, isImage, name, typeLabel, isUploading, isError, errorMessage } = useAttachmentState();
  return (
    <AttachmentPrimitive.Root
      render={<Attachment size="sm" state={isError ? "error" : isUploading ? "uploading" : "done"} />}
      className={cn(isComposer && "animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none")}
    >
      <AttachmentMedia variant={src && !isUploading && !isError ? "image" : "icon"}>
        {isUploading ? (
          <Spinner />
        ) : isError ? (
          <FileWarningIcon aria-hidden="true" />
        ) : src ? (
          <img alt="" src={src} />
        ) : (
          <FileTextIcon aria-hidden="true" />
        )}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{name}</AttachmentTitle>
        <AttachmentDescription>{errorMessage ?? (isUploading ? "Uploading" : typeLabel)}</AttachmentDescription>
      </AttachmentContent>
      {isComposer ? (
        <AttachmentActions>
          <AttachmentPrimitive.Remove render={<AttachmentAction aria-label={`Remove ${name}`} />}>
            <XIcon aria-hidden="true" />
          </AttachmentPrimitive.Remove>
        </AttachmentActions>
      ) : null}
      {isImage && src ? (
        <Dialog>
          <DialogTrigger render={<AttachmentTrigger aria-label={`Preview ${name}`} className="cursor-zoom-in" />} />
          <DialogContent className="p-2 sm:max-w-3xl">
            <DialogTitle className="sr-only">Preview {name}</DialogTitle>
            <div className="bg-background relative mx-auto flex max-h-[80dvh] w-full items-center justify-center overflow-hidden rounded-sm">
              <AttachmentPreview src={src} name={name} />
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </AttachmentPrimitive.Root>
  );
};

export const UserMessageAttachments: FC = () => {
  return (
    <AttachmentGroup className="aui-user-message-attachments-end col-span-full col-start-1 row-start-1 w-full justify-end empty:hidden">
      <MessagePrimitive.Attachments>
        {() => <AttachmentUI />}
      </MessagePrimitive.Attachments>
    </AttachmentGroup>
  );
};

export const ComposerAttachments: FC = () => {
  return (
    <AttachmentGroup className="aui-composer-attachments w-full gap-2 empty:hidden">
      <ComposerPrimitive.Attachments>
        {() => <AttachmentUI />}
      </ComposerPrimitive.Attachments>
    </AttachmentGroup>
  );
};

export const ComposerAddAttachment: FC = () => {
  return (
    <ComposerPrimitive.AddAttachment
      // Edited: the Prompt Input demo's attach button, an outline pill
      render={<InputGroupButton pill size="icon-sm" variant="outline" className="aui-composer-add-attachment" aria-label="Attach files" />}
    >
      <PlusIcon aria-hidden="true" />
    </ComposerPrimitive.AddAttachment>
  );
};
