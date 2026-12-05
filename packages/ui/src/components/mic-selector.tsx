"use client";

import { ChevronsUpDownIcon, MicIcon } from "lucide-react";
import type React from "react";
import { createContext, useContext, useEffect, useState } from "react";
import { cn } from "@harness-ui/ui/lib/utils";
import { Button, type ButtonProps } from "@harness-ui/ui/components/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@harness-ui/ui/components/command";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@harness-ui/ui/components/popover";

/** A microphone: what the list needs of the browser's `MediaDeviceInfo`. */
export interface MicSelectorDevice {
  deviceId: string;
  label: string;
}

/** The row that asks for the microphone, so the devices get their names. */
const PERMISSION = "mic-selector-permission";

/** What a microphone without a name shows, unless `unknownLabel` says otherwise. */
const UNKNOWN = "Unknown microphone";

/** A USB device's vendor and product ids at the end of its name: `(046d:0825)`. */
const HARDWARE_ID = /\s*\(([\da-fA-F]{4}:[\da-fA-F]{4})\)$/;

/** A label split into its name and the hardware id that may end it. */
const partsOf = (label: string) => {
  const match = HARDWARE_ID.exec(label);

  return match
    ? { hardwareId: match[1] ?? "", name: label.slice(0, match.index) }
    : { hardwareId: "", name: label };
};

const canListMicrophones = () =>
  typeof navigator !== "undefined" &&
  typeof navigator.mediaDevices?.enumerateDevices === "function";

/** The audio inputs, without the nameless stand-in a browser lists before access. */
const listMicrophones = async () => {
  const devices = await navigator.mediaDevices.enumerateDevices();

  return devices.filter(
    (device) => device.kind === "audioinput" && device.deviceId !== ""
  );
};

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Couldn't list the microphones";

/** The browser's microphones, as `useAudioDevices` returns them. */
export interface AudioDevices {
  /** The audio inputs, kept current as they're plugged in and out. */
  devices: MediaDeviceInfo[];
  /** Why they couldn't be listed, or access was refused; else `null`. */
  error: string | null;
  /** Whether the page may use the microphone, so the devices have names. */
  hasPermission: boolean;
  /** Asks for the microphone (the browser's prompt), then lists the devices again with their names. */
  loadDevices: () => Promise<void>;
  /** Whether they're being listed. */
  loading: boolean;
}

const AudioDevicesContext = createContext<AudioDevices | null>(null);

/**
 * The browser's microphones, from the `MicSelector` around it: for a part
 * of your own inside it (a count, a button that asks for access). Listing
 * them asks for nothing; their names come once the page may use the
 * microphone, which `loadDevices` asks for.
 */
export const useAudioDevices = () => {
  const context = useContext(AudioDevicesContext);

  if (!context) {
    throw new Error("useAudioDevices must be used within MicSelector");
  }

  return context;
};

interface MicSelectorContextValue {
  /** Whether the list starts with the row that asks for access. */
  asking: boolean;
  /** Picks a row: selects its microphone and closes, or asks for access. */
  choose: (value: string) => void;
  /** Every microphone listed. */
  devices: MicSelectorDevice[];
  /** What a microphone without a name shows. */
  unknownLabel: string;
  value: string | undefined;
}

const MicSelectorContext = createContext<MicSelectorContextValue | null>(null);

const useMicSelector = () => {
  const context = useContext(MicSelectorContext);

  if (!context) {
    throw new Error("MicSelector parts must be used within MicSelector");
  }

  return context;
};

export interface MicSelectorProps
  extends Omit<
    React.ComponentProps<typeof Popover>,
    "defaultOpen" | "onOpenChange" | "open"
  > {
  /** Whether it starts open, when uncontrolled. */
  defaultOpen?: boolean;
  /** The microphone selected at first, when uncontrolled: its `deviceId`. */
  defaultValue?: string;
  /**
   * The microphones to list instead of the browser's: your own list, or
   * a demo's. Without it, it lists the browser's.
   */
  devices?: MicSelectorDevice[];
  /** Called when it opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Called with the `deviceId` of the microphone picked. */
  onValueChange?: (value: string | undefined) => void;
  /** Whether it's open (controlled). */
  open?: boolean;
  /**
   * What a microphone the browser gives no name shows, in the list and the
   * trigger, and what the search matches it by.
   *
   * @default "Unknown microphone"
   */
  unknownLabel?: string;
  /** The selected microphone's `deviceId` (controlled). */
  value?: string;
}

/**
 * Picks the microphone to record from: a trigger that shows the selected
 * one and opens a searchable list of the browser's audio inputs, kept
 * current as they're plugged in and out. Until the page may use the
 * microphone, browsers hide the devices' names: the list then starts with
 * a row that asks for access, so opening it never prompts.
 */
export const MicSelector = (props: MicSelectorProps) => {
  const {
    defaultOpen = false,
    defaultValue,
    devices,
    onOpenChange,
    onValueChange,
    open,
    unknownLabel = UNKNOWN,
    value,
    ...rest
  } = props;
  const [found, setFound] = useState<MediaDeviceInfo[]>([]);
  // Edited: a browser that can't list microphones starts in that state, not set from the effect (react-hooks lint).
  const [loading, setLoading] = useState(canListMicrophones);
  const [error, setError] = useState<string | null>(() =>
    canListMicrophones() ? null : "This browser can't list microphones"
  );
  const [granted, setGranted] = useState(false);
  const [ownValue, setOwnValue] = useState(defaultValue);
  const [ownOpen, setOwnOpen] = useState(defaultOpen);
  const hasPermission = granted || found.some((device) => device.label !== "");
  const listed: MicSelectorDevice[] = devices ?? found;
  const asking = !(devices || hasPermission);
  const selected = value ?? ownValue;
  const isOpen = open ?? ownOpen;

  // Listing the microphones asks for nothing: only `loadDevices` prompts.
  useEffect(() => {
    if (!canListMicrophones()) return;
    let live = true;
    const refresh = () => {
      listMicrophones()
        .then((list) => {
          if (live) {
            setFound(list);
            setError(null);
          }
        })
        .catch((cause) => {
          if (live) {
            setError(messageOf(cause));
          }
        })
        .finally(() => {
          if (live) {
            setLoading(false);
          }
        });
    };
    refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);

    return () => {
      live = false;
      navigator.mediaDevices.removeEventListener("devicechange", refresh);
    };
  }, []);

  const loadDevices = async () => {
    if (!canListMicrophones()) {
      return;
    }
    setLoading(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });
      for (const track of stream.getTracks()) {
        track.stop();
      }
      setGranted(true);
      setFound(await listMicrophones());
      setError(null);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoading(false);
    }
  };

  const changeOpen = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };

  const choose = (next: string) => {
    if (next === PERMISSION) {
      loadDevices();
      return;
    }
    setOwnValue(next);
    onValueChange?.(next);
    changeOpen(false);
  };

  return (
    <AudioDevicesContext.Provider
      value={{ devices: found, error, hasPermission, loadDevices, loading }}
    >
      <MicSelectorContext.Provider
        value={{
          asking,
          choose,
          devices: listed,
          unknownLabel,
          value: selected,
        }}
      >
        <Popover
          onOpenChange={(next) => changeOpen(next)}
          open={isOpen}
          {...rest}
        />
      </MicSelectorContext.Provider>
    </AudioDevicesContext.Provider>
  );
};

/** The button that opens the list: an outline Button with a chevron at its end. */
export const MicSelectorTrigger = (
  props: React.ComponentProps<typeof PopoverTrigger> &
    Pick<ButtonProps, "size" | "variant">
) => {
  const { children, className, size, variant = "outline", ...rest } = props;

  return (
    <PopoverTrigger
      className={cn("justify-between gap-2", className)}
      data-slot="mic-selector-trigger"
      render={<Button size={size} variant={variant} />}
      {...rest}
    >
      {children}
      <ChevronsUpDownIcon
        aria-hidden="true"
        className="shrink-0 text-muted-foreground"
      />
    </PopoverTrigger>
  );
};

/**
 * Keeps the rows whose microphone's name holds the search, and the row that
 * asks for access: a device's id is a hash that would match any letters.
 */
const matches = (_value: string, search: string, keywords?: string[]) =>
  !keywords?.length ||
  keywords.join(" ").toLowerCase().includes(search.trim().toLowerCase())
    ? 1
    : 0;

interface MicSelectorContentProps
  extends React.ComponentProps<typeof PopoverContent> {
  /**
   * The popover's name, read only by screen readers.
   *
   * @default "Microphone"
   */
  title?: string;
}

/** The popover, as wide as its trigger, holding the search and the list. */
export const MicSelectorContent = (props: MicSelectorContentProps) => {
  const {
    align = "start",
    children,
    className,
    title = "Microphone",
    ...rest
  } = props;

  return (
    <PopoverContent
      align={align}
      className={cn("w-(--anchor-width) min-w-56 p-0", className)}
      data-slot="mic-selector-content"
      {...rest}
    >
      <PopoverTitle className="sr-only">{title}</PopoverTitle>
      <Command filter={matches}>{children}</Command>
    </PopoverContent>
  );
};

/** The search field over the list. */
export const MicSelectorInput = (
  props: React.ComponentProps<typeof CommandInput>
) => {
  const { placeholder = "Search microphones...", ...rest } = props;

  return (
    <CommandInput
      data-slot="mic-selector-input"
      placeholder={placeholder}
      {...rest}
    />
  );
};

interface MicSelectorListProps
  extends React.ComponentProps<typeof CommandList> {
  /**
   * What the row that asks for the microphone says once asking failed:
   * access refused, no microphone, or a page that may not use one. Picking
   * it asks again.
   *
   * @default "Couldn't access the microphone"
   */
  errorLabel?: string;
  /**
   * The row that asks for the microphone, shown until the page may use it.
   *
   * @default "Allow microphone access"
   */
  permissionLabel?: string;
}

/**
 * The microphones, one `MicSelectorItem` each with its `MicSelectorLabel`,
 * after the row that asks for access while the browser hides their names.
 * Its children (`MicSelectorEmpty`) show when the search matches none.
 */
export const MicSelectorList = (props: MicSelectorListProps) => {
  const {
    children,
    className,
    errorLabel = "Couldn't access the microphone",
    permissionLabel = "Allow microphone access",
    ...rest
  } = props;
  const { asking, choose, devices, unknownLabel } = useMicSelector();
  const { error } = useAudioDevices();

  return (
    <CommandList
      className={cn("p-1", className)}
      data-slot="mic-selector-list"
      {...rest}
    >
      {children}
      {asking ? (
        <CommandItem
          data-slot="mic-selector-permission"
          onSelect={() => choose(PERMISSION)}
          value={PERMISSION}
        >
          <MicIcon aria-hidden="true" />
          <span>{error ? errorLabel : permissionLabel}</span>
        </CommandItem>
      ) : null}
      {devices.map((device) => (
        <MicSelectorItem key={device.deviceId} value={device.deviceId}>
          <MicSelectorLabel device={device} unknownLabel={unknownLabel} />
        </MicSelectorItem>
      ))}
    </CommandList>
  );
};

/** What the list shows when the search matches no microphone. */
export const MicSelectorEmpty = (
  props: React.ComponentProps<typeof CommandEmpty>
) => {
  const { children, ...rest } = props;

  return (
    <CommandEmpty data-slot="mic-selector-empty" {...rest}>
      {children || "No microphone found."}
    </CommandEmpty>
  );
};

interface MicSelectorItemProps
  extends React.ComponentProps<typeof CommandItem> {
  /** The microphone's `deviceId`. */
  value: string;
}

/** One microphone in the list; picking it selects it and closes the list. */
export const MicSelectorItem = (props: MicSelectorItemProps) => {
  const { keywords, onSelect, value, ...rest } = props;
  const { choose, devices, unknownLabel, value: selected } = useMicSelector();
  const device = devices.find((item) => item.deviceId === value);

  return (
    <CommandItem
      aria-current={value === selected || undefined}
      data-checked={value === selected}
      data-slot="mic-selector-item"
      keywords={keywords ?? [device?.label || unknownLabel]}
      onSelect={(current) => {
        onSelect?.(current);
        choose(value);
      }}
      value={value}
      {...rest}
    />
  );
};

interface MicSelectorLabelProps extends React.ComponentProps<"span"> {
  /** The microphone to name. */
  device: MicSelectorDevice;
  /**
   * What it shows when the microphone has no name. Inside a MicSelector,
   * the list and the trigger pass MicSelector's `unknownLabel`.
   *
   * @default "Unknown microphone"
   */
  unknownLabel?: string;
}

/**
 * A microphone's name, its USB vendor and product ids (`046d:0825`), when
 * its name ends with them, muted after it.
 */
export const MicSelectorLabel = (props: MicSelectorLabelProps) => {
  const { className, device, unknownLabel = UNKNOWN, ...rest } = props;
  const parts = partsOf(device.label);

  return (
    <span
      className={cn("min-w-0 truncate", className)}
      data-slot="mic-selector-label"
      {...rest}
    >
      {parts.name || unknownLabel}
      {parts.hardwareId ? (
        <span className="ms-1 text-muted-foreground">({parts.hardwareId})</span>
      ) : null}
    </span>
  );
};

interface MicSelectorValueProps extends React.ComponentProps<"span"> {
  /**
   * What it says before a microphone is selected.
   *
   * @default "Select microphone..."
   */
  placeholder?: string;
}

/** The selected microphone's label in the trigger, or the placeholder. */
export const MicSelectorValue = (props: MicSelectorValueProps) => {
  const { className, placeholder = "Select microphone...", ...rest } = props;
  const { devices, unknownLabel, value } = useMicSelector();
  const device = devices.find((item) => item.deviceId === value);

  if (!device) {
    return (
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-start text-muted-foreground",
          className
        )}
        data-slot="mic-selector-value"
        {...rest}
      >
        {placeholder}
      </span>
    );
  }

  return (
    <MicSelectorLabel
      className={cn("flex-1 text-start", className)}
      data-slot="mic-selector-value"
      device={device}
      unknownLabel={unknownLabel}
      {...rest}
    />
  );
};
