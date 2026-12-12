import { useEffect, useId, useMemo, useState } from "react";
import { z } from "zod";

interface FieldSchema {
  type?: "string" | "number" | "integer" | "boolean";
  enum?: (string | number)[];
  title?: string;
  description?: string;
  group?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  pattern?: string;
}

interface ObjectSchema {
  properties?: Record<string, FieldSchema>;
}

const GROUP_ORDER = ["", "mock", "security", "protection", "performance", "resources", "advanced"];
const GROUP_LABEL: Record<string, string> = {
  mock: "Mock behaviour",
  security: "Security",
  protection: "Protection",
  performance: "Performance",
  resources: "Resources",
  advanced: "Advanced",
};

const cache = new WeakMap<z.ZodObject, ObjectSchema>();
function jsonSchema(schema: z.ZodObject): ObjectSchema {
  let out = cache.get(schema);
  if (!out) {
    out = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as ObjectSchema;
    cache.set(schema, out);
  }
  return out;
}

export interface SchemaFormProps {
  schema: z.ZodObject;
  values: Record<string, unknown>;
  overrides: Record<string, unknown> | undefined;
  onChange: (key: string, value: unknown) => void;
  hidden?: string[];
}

export function SchemaForm({ schema, values, overrides, onChange, hidden = [] }: SchemaFormProps) {
  const fields = useMemo(() => Object.entries(jsonSchema(schema).properties ?? {}).filter(([k]) => !hidden.includes(k)), [schema, hidden]);
  // Known groups in a fixed order, then any group a manifest introduces, so no field is ever left out.
  const order = [...GROUP_ORDER, ...new Set(fields.map(([, f]) => f.group ?? "").filter((g) => !GROUP_ORDER.includes(g)))];
  const groups = order.map((g) => ({ group: g, fields: fields.filter(([, f]) => (f.group ?? "") === g) })).filter((g) => g.fields.length);

  return (
    <div className="schema-form">
      {groups.map(({ group, fields: groupFields }) => {
        const body = groupFields.map(([key, field]) => (
          <Field
            key={key}
            name={key}
            field={field}
            value={values[key]}
            modified={overrides !== undefined && key in overrides}
            onChange={(v) => onChange(key, v)}
          />
        ));
        if (!group) return <div key="essentials" className="field-list">{body}</div>;
        const modifiedCount = groupFields.filter(([k]) => overrides && k in overrides).length;
        return (
          <details key={group} className="field-group">
            <summary>
              <span>{GROUP_LABEL[group] ?? group}</span>
              {modifiedCount > 0 && <span className="field-group-count">{modifiedCount} changed</span>}
            </summary>
            <div className="field-list">{body}</div>
          </details>
        );
      })}
    </div>
  );
}

function Field({
  name,
  field,
  value,
  modified,
  onChange,
}: {
  name: string;
  field: FieldSchema;
  value: unknown;
  modified: boolean;
  onChange: (value: unknown) => void;
}) {
  const id = useId();
  const descId = `${id}-desc`;
  const errId = `${id}-err`;
  const title = field.title ?? name;
  const [error, setError] = useState<string>();

  let control: React.ReactNode;
  if (field.type === "boolean") {
    control = (
      <button
        id={id}
        type="button"
        role="switch"
        className="switch"
        aria-checked={value === true}
        aria-describedby={field.description ? descId : undefined}
        onClick={() => onChange(!(value === true))}
      >
        <span className="switch-thumb" />
      </button>
    );
  } else if (field.enum) {
    const options = field.enum.map(String);
    const short = options.length <= 3 && options.every((o) => o.length <= 12);
    control = short ? (
      <div className="segmented" role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={field.description ? descId : undefined}>
        {options.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={String(value) === option}
            tabIndex={String(value) === option ? 0 : -1}
            onClick={() => onChange(option)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
              e.preventDefault();
              const i = options.indexOf(String(value));
              const next = options[(i + (e.key === "ArrowRight" ? 1 : options.length - 1)) % options.length]!;
              onChange(next);
              const group = e.currentTarget.parentElement;
              requestAnimationFrame(() => group?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
            }}
          >
            {option.replaceAll("_", " ")}
          </button>
        ))}
      </div>
    ) : (
      <select id={id} value={String(value)} aria-describedby={field.description ? descId : undefined} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  } else {
    control = (
      <DraftInput
        id={id}
        field={field}
        value={value}
        describedBy={[field.description ? descId : "", error ? errId : ""].filter(Boolean).join(" ") || undefined}
        onError={setError}
        onCommit={onChange}
      />
    );
  }

  return (
    <div className="field" data-type={field.enum ? "enum" : field.type}>
      <div className="field-head">
        <label id={`${id}-label`} htmlFor={field.enum && field.enum.length <= 3 ? undefined : id}>
          {title}
        </label>
        {modified && (
          <button type="button" className="field-reset" onClick={() => onChange(undefined)} title={`Reset to default (${String(field.default)})`}>
            <span className="field-modified-dot" aria-hidden="true" />
            Reset
          </button>
        )}
      </div>
      {control}
      {error && (
        <p className="field-error" id={errId} role="alert">
          {error}
        </p>
      )}
      {field.description && (
        <p className="field-desc" id={descId}>
          {field.description}
        </p>
      )}
    </div>
  );
}

function DraftInput({
  id,
  field,
  value,
  describedBy,
  onError,
  onCommit,
}: {
  id: string;
  field: FieldSchema;
  value: unknown;
  describedBy?: string;
  onError: (message: string | undefined) => void;
  onCommit: (value: unknown) => void;
}) {
  const numeric = field.type === "number" || field.type === "integer";
  const [draft, setDraft] = useState(String(value ?? ""));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setDraft(String(value ?? ""));
    setInvalid(false);
    onError(undefined);
  }, [value]);

  const validate = (raw: string): { ok: true; value: unknown } | { ok: false; message: string } => {
    const text = raw.trim();
    if (numeric) {
      const n = Number(text.replaceAll(/[_\s,]/g, ""));
      if (text === "" || !Number.isFinite(n)) return { ok: false, message: "Enter a number." };
      if (field.type === "integer" && !Number.isInteger(n)) return { ok: false, message: "Enter a whole number." };
      if (field.minimum !== undefined && n < field.minimum) return { ok: false, message: `Must be at least ${field.minimum}.` };
      if (field.maximum !== undefined && n > field.maximum) return { ok: false, message: `Must be at most ${field.maximum}.` };
      return { ok: true, value: n };
    }
    if (field.pattern && !new RegExp(field.pattern).test(text)) return { ok: false, message: "That value is not allowed here." };
    return { ok: true, value: text };
  };

  const commit = () => {
    const result = validate(draft);
    if (!result.ok) {
      setInvalid(true);
      onError(result.message);
      return;
    }
    setInvalid(false);
    onError(undefined);
    if (result.value !== value) onCommit(result.value);
  };

  return (
    <input
      id={id}
      type="text"
      inputMode={numeric ? (field.type === "integer" ? "numeric" : "decimal") : "text"}
      value={draft}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      spellCheck={false}
      autoComplete="off"
      className={numeric ? "input-numeric" : undefined}
      onChange={(e) => {
        setDraft(e.target.value);
        if (invalid) {
          const r = validate(e.target.value);
          setInvalid(!r.ok);
          onError(r.ok ? undefined : r.message);
        }
      }}
      onFocus={(e) => numeric && e.currentTarget.select()}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") {
          setDraft(String(value ?? ""));
          setInvalid(false);
          onError(undefined);
        }
      }}
    />
  );
}
