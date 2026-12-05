"use client";

import { ChevronRightIcon } from "lucide-react";
import type React from "react";
import { createContext, useContext } from "react";
import { cn } from "@harness-ui/ui/lib/utils";
import { Badge, type BadgeVariant } from "@harness-ui/ui/components/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@harness-ui/ui/components/collapsible";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A parameter of the endpoint: in its path, its query or a header. */
export interface SchemaParameter {
  /** What the parameter does, under its name. */
  description?: string;
  /** Where the request carries it: in the path, the query string or a header. */
  location?: "path" | "query" | "header";
  /** The parameter's name, as the request spells it. */
  name: string;
  /** Marks it required; the rest are optional. */
  required?: boolean;
  /** Its type, shown as a badge (`string`, `integer`, `boolean`…). */
  type: string;
}

/** A field of a body. An object lists its `properties`, an array its `items`. */
export interface SchemaProperty {
  /** What the field holds, under its name. */
  description?: string;
  /** For an `array`: the shape of each item, which opens under the field. */
  items?: SchemaProperty;
  /** The field's key in the body. */
  name: string;
  /** For an `object`: its fields, which open under it. */
  properties?: SchemaProperty[];
  /** Marks it required; the rest are optional. */
  required?: boolean;
  /** Its type, shown as a badge (`string`, `object`, `array`…). */
  type: string;
}

interface SchemaDisplayContextValue {
  description?: string;
  method: HttpMethod;
  parameters?: SchemaParameter[];
  path: string;
  requestBody?: SchemaProperty[];
  responseBody?: SchemaProperty[];
}

const SchemaDisplayContext = createContext<SchemaDisplayContextValue>({
  method: "GET",
  path: "",
});

/** Each method's color: reads are green, writes blue, changes amber, deletes red. */
const METHOD_VARIANTS: Record<HttpMethod, BadgeVariant> = {
  DELETE: "destructive",
  GET: "success",
  PATCH: "warning",
  POST: "info",
  PUT: "warning",
};

/** A `{param}` in a path: split on it, the params land at the odd places. */
const PATH_PARAM = /(\{[^}]+\})/;

const TRIGGER =
  "group/schema-trigger flex w-full min-w-0 items-center gap-2 px-4 py-3 text-start outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset";

/**
 * The chevron of a part that opens: it turns down when open, and points the
 * way its own row reads. `:dir()` reads that row's `dir`, which an Ark UI
 * trigger writes from its locale, where `rtl:` would follow any `dir` above it.
 */
const SchemaChevron = () => (
  <ChevronRightIcon
    aria-hidden="true"
    className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded/schema-trigger:rotate-90 motion-reduce:transition-none [&:dir(rtl)]:-scale-x-100 [&:dir(rtl)]:group-aria-expanded/schema-trigger:-rotate-90"
  />
);

const SchemaRequired = () => (
  <Badge data-slot="schema-display-required" variant="destructive">
    required
  </Badge>
);

export interface SchemaDisplayProps extends React.ComponentProps<"div"> {
  /** What the endpoint does, under its header. */
  description?: string;
  /** The HTTP method: its badge's color. */
  method: HttpMethod;
  /** Its path, query and header parameters. */
  parameters?: SchemaParameter[];
  /** The path; each `{param}` in it is highlighted. */
  path: string;
  /** The request body's fields. */
  requestBody?: SchemaProperty[];
  /** The response body's fields. */
  responseBody?: SchemaProperty[];
}

export const SchemaDisplay = (props: SchemaDisplayProps) => {
  const {
    method,
    path,
    description,
    parameters,
    requestBody,
    responseBody,
    className,
    children,
    ...rest
  } = props;

  return (
    <SchemaDisplayContext.Provider
      value={{
        description,
        method,
        parameters,
        path,
        requestBody,
        responseBody,
      }}
    >
      <div
        className={cn(
          "not-prose w-full min-w-0 overflow-hidden rounded-lg border bg-background text-foreground",
          className
        )}
        data-slot="schema-display"
        {...rest}
      >
        {children ?? (
          <>
            <SchemaDisplayHeader>
              <SchemaDisplayMethod />
              <SchemaDisplayPath />
            </SchemaDisplayHeader>
            {description ? <SchemaDisplayDescription /> : null}
            <SchemaDisplayContent>
              {parameters && parameters.length > 0 ? (
                <SchemaDisplayParameters />
              ) : null}
              {requestBody && requestBody.length > 0 ? (
                <SchemaDisplayRequest />
              ) : null}
              {responseBody && responseBody.length > 0 ? (
                <SchemaDisplayResponse />
              ) : null}
            </SchemaDisplayContent>
          </>
        )}
      </div>
    </SchemaDisplayContext.Provider>
  );
};

export type SchemaDisplayHeaderProps = React.ComponentProps<"div">;

export const SchemaDisplayHeader = (props: SchemaDisplayHeaderProps) => {
  const { className, ...rest } = props;

  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-3 border-b px-4 py-3",
        className
      )}
      data-slot="schema-display-header"
      {...rest}
    />
  );
};

export type SchemaDisplayMethodProps = React.ComponentProps<typeof Badge>;

export const SchemaDisplayMethod = (props: SchemaDisplayMethodProps) => {
  const { className, children, ...rest } = props;
  const { method } = useContext(SchemaDisplayContext);

  return (
    <Badge
      className={cn("shrink-0 font-mono", className)}
      data-method={method}
      data-slot="schema-display-method"
      variant={METHOD_VARIANTS[method]}
      {...rest}
    >
      {children ?? method}
    </Badge>
  );
};

export type SchemaDisplayPathProps = React.ComponentProps<"span">;

export const SchemaDisplayPath = (props: SchemaDisplayPathProps) => {
  const { className, children, ...rest } = props;
  const { path } = useContext(SchemaDisplayContext);

  return (
    <span
      className={cn(
        "wrap-anywhere min-w-0 text-start font-mono text-sm",
        className
      )}
      data-slot="schema-display-path"
      dir="ltr"
      {...rest}
    >
      {children ??
        path.split(PATH_PARAM).map((part, index) =>
          index % 2 === 1 ? (
            <span
              className="text-primary"
              data-slot="schema-display-path-param"
              // biome-ignore lint/suspicious/noArrayIndexKey: a part is its place in the path.
              key={index}
            >
              {part}
            </span>
          ) : (
            part
          )
        )}
    </span>
  );
};

export type SchemaDisplayDescriptionProps = React.ComponentProps<"p">;

export const SchemaDisplayDescription = (
  props: SchemaDisplayDescriptionProps
) => {
  const { className, children, ...rest } = props;
  const { description } = useContext(SchemaDisplayContext);

  return (
    <p
      className={cn(
        "border-b px-4 py-3 text-muted-foreground text-sm",
        className
      )}
      data-slot="schema-display-description"
      {...rest}
    >
      {children ?? description}
    </p>
  );
};

export type SchemaDisplayContentProps = React.ComponentProps<"div">;

export const SchemaDisplayContent = (props: SchemaDisplayContentProps) => {
  const { className, ...rest } = props;

  return (
    <div
      className={cn("flex min-w-0 flex-col divide-y", className)}
      data-slot="schema-display-content"
      {...rest}
    />
  );
};

export type SchemaDisplayParametersProps = React.ComponentProps<
  typeof Collapsible
>;

export const SchemaDisplayParameters = (
  props: SchemaDisplayParametersProps
) => {
  const { className, children, defaultOpen = true, ...rest } = props;
  const { parameters } = useContext(SchemaDisplayContext);

  return (
    <Collapsible
      className={cn("min-w-0", className)}
      data-slot="schema-display-parameters"
      defaultOpen={defaultOpen}
      {...rest}
    >
      <CollapsibleTrigger className={TRIGGER}>
        <SchemaChevron />
        <span className="font-medium text-sm">Parameters</span>
        <Badge className="ms-auto" variant="secondary">
          {parameters?.length ?? 0}
        </Badge>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col divide-y border-t">
          {children ??
            parameters?.map((parameter) => (
              <SchemaDisplayParameter
                description={parameter.description}
                key={parameter.name}
                location={parameter.location}
                name={parameter.name}
                required={parameter.required}
                type={parameter.type}
              />
            ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};

export type SchemaDisplayParameterProps = React.ComponentProps<"div"> &
  SchemaParameter;

export const SchemaDisplayParameter = (props: SchemaDisplayParameterProps) => {
  const { name, type, required, description, location, className, ...rest } =
    props;

  return (
    <div
      className={cn("min-w-0 py-3 ps-10 pe-4", className)}
      data-slot="schema-display-parameter"
      {...rest}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-mono text-sm" dir="ltr">
          {name}
        </span>
        <Badge className="font-mono" dir="ltr" variant="outline">
          {type}
        </Badge>
        {location ? <Badge variant="secondary">{location}</Badge> : null}
        {required ? <SchemaRequired /> : null}
      </div>
      {description ? (
        <p className="mt-1 text-muted-foreground text-sm">{description}</p>
      ) : null}
    </div>
  );
};

export type SchemaDisplayRequestProps = React.ComponentProps<
  typeof Collapsible
>;

export const SchemaDisplayRequest = (props: SchemaDisplayRequestProps) => {
  const { className, children, defaultOpen = true, ...rest } = props;
  const { requestBody } = useContext(SchemaDisplayContext);

  return (
    <Collapsible
      className={cn("min-w-0", className)}
      data-slot="schema-display-request"
      defaultOpen={defaultOpen}
      {...rest}
    >
      <CollapsibleTrigger className={TRIGGER}>
        <SchemaChevron />
        <span className="font-medium text-sm">Request Body</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <SchemaDisplayBody className="border-t">
          {children ??
            requestBody?.map((property) => (
              <SchemaDisplayProperty
                description={property.description}
                items={property.items}
                key={property.name}
                name={property.name}
                properties={property.properties}
                required={property.required}
                type={property.type}
              />
            ))}
        </SchemaDisplayBody>
      </CollapsibleContent>
    </Collapsible>
  );
};

export type SchemaDisplayResponseProps = React.ComponentProps<
  typeof Collapsible
>;

export const SchemaDisplayResponse = (props: SchemaDisplayResponseProps) => {
  const { className, children, defaultOpen = true, ...rest } = props;
  const { responseBody } = useContext(SchemaDisplayContext);

  return (
    <Collapsible
      className={cn("min-w-0", className)}
      data-slot="schema-display-response"
      defaultOpen={defaultOpen}
      {...rest}
    >
      <CollapsibleTrigger className={TRIGGER}>
        <SchemaChevron />
        <span className="font-medium text-sm">Response</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <SchemaDisplayBody className="border-t">
          {children ??
            responseBody?.map((property) => (
              <SchemaDisplayProperty
                description={property.description}
                items={property.items}
                key={property.name}
                name={property.name}
                properties={property.properties}
                required={property.required}
                type={property.type}
              />
            ))}
        </SchemaDisplayBody>
      </CollapsibleContent>
    </Collapsible>
  );
};

export type SchemaDisplayBodyProps = React.ComponentProps<"div">;

export const SchemaDisplayBody = (props: SchemaDisplayBodyProps) => {
  const { className, ...rest } = props;

  return (
    <div
      className={cn("flex min-w-0 flex-col divide-y", className)}
      data-slot="schema-display-body"
      {...rest}
    />
  );
};

export type SchemaDisplayPropertyProps = React.ComponentProps<"div"> &
  SchemaProperty & {
    /** How deep in the body it is: each level steps in 1rem. */
    depth?: number;
  };

export const SchemaDisplayProperty = (props: SchemaDisplayPropertyProps) => {
  const {
    name,
    type,
    required,
    description,
    properties,
    items,
    depth = 0,
    className,
    style,
    ...rest
  } = props;
  const inset = `${2.5 + depth}rem`;

  if (properties || items) {
    return (
      <Collapsible
        className={cn("min-w-0", className)}
        data-depth={depth}
        data-slot="schema-display-property"
        defaultOpen={depth < 2}
        style={style}
        {...rest}
      >
        <CollapsibleTrigger
          className={cn(TRIGGER, "flex-wrap")}
          style={{ paddingInlineStart: inset }}
        >
          <SchemaChevron />
          <span className="font-mono text-sm" dir="ltr">
            {name}
          </span>
          <Badge className="font-mono" dir="ltr" variant="outline">
            {type}
          </Badge>
          {required ? <SchemaRequired /> : null}
        </CollapsibleTrigger>
        {description ? (
          <p
            className="-mt-2 pe-4 pb-3 text-muted-foreground text-sm"
            style={{ paddingInlineStart: `calc(${inset} + 1.5rem)` }}
          >
            {description}
          </p>
        ) : null}
        <CollapsibleContent>
          <SchemaDisplayBody className="border-t">
            {properties?.map((property) => (
              <SchemaDisplayProperty
                depth={depth + 1}
                description={property.description}
                items={property.items}
                key={property.name}
                name={property.name}
                properties={property.properties}
                required={property.required}
                type={property.type}
              />
            ))}
            {items ? (
              <SchemaDisplayProperty
                depth={depth + 1}
                description={items.description}
                items={items.items}
                name={`${name}[]`}
                properties={items.properties}
                required={items.required}
                type={items.type}
              />
            ) : null}
          </SchemaDisplayBody>
        </CollapsibleContent>
      </Collapsible>
    );
  }

  return (
    <div
      className={cn("min-w-0 py-3 pe-4", className)}
      data-depth={depth}
      data-slot="schema-display-property"
      style={{ paddingInlineStart: inset, ...style }}
      {...rest}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span aria-hidden="true" className="size-4 shrink-0" />
        <span className="font-mono text-sm" dir="ltr">
          {name}
        </span>
        <Badge className="font-mono" dir="ltr" variant="outline">
          {type}
        </Badge>
        {required ? <SchemaRequired /> : null}
      </div>
      {description ? (
        <p className="mt-1 ps-6 text-muted-foreground text-sm">{description}</p>
      ) : null}
    </div>
  );
};

export type SchemaDisplayExampleProps = React.ComponentProps<"pre">;

export const SchemaDisplayExample = (props: SchemaDisplayExampleProps) => {
  const { className, ...rest } = props;

  return (
    <pre
      className={cn(
        "m-4 overflow-auto rounded-md border bg-muted/50 p-3 text-start font-mono text-xs leading-relaxed outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        className
      )}
      data-slot="schema-display-example"
      dir="ltr"
      // A `pre` is generic, which a label can't name: as a region, the label you give it names this Tab stop.
      role="region"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the example scrolls, so a keyboard can focus and scroll it.
      tabIndex={0}
      {...rest}
    />
  );
};
