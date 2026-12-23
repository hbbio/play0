export type Text = string | RegExp;
export type TextMatch = { text: string; exact?: boolean; flags?: string };
export function textMatch(value: Text, exact?: boolean): TextMatch {
  return typeof value === "string"
    ? exact === undefined
      ? { text: value }
      : { text: value, exact }
    : { text: value.source, flags: value.flags };
}
export interface RoleOptions {
  name?: Text;
  exact?: boolean;
  level?: number;
  includeHidden?: boolean;
  checked?: boolean;
  expanded?: boolean;
  selected?: boolean;
}
export type Query =
  | { type: "css"; css: string }
  | { type: "index"; index: number }
  | { type: "or" | "and"; query: Query[] }
  | { type: "filter"; has?: Query[]; hasNot?: Query[]; text?: TextMatch; notText?: TextMatch }
  | {
      type: "match";
      attribute: "text" | "label" | "title" | "alt" | "placeholder";
      match: TextMatch;
    }
  | { type: "role"; role: string; options: Omit<RoleOptions, "name">; name?: TextMatch };

/** Serialized with a locator operation. It only traverses the current document. */
export function select(steps: Query[], root: ParentNode = document): Element[] {
  const clean = (text: string) => text.replace(/\s+/g, " ").trim();
  const snippets = new WeakMap<Element, string>();
  const hiddenCache = new WeakMap<Element, boolean>();
  const skippedTags = new Set(["HEAD", "TITLE", "SCRIPT", "STYLE", "TEMPLATE"]);
  const textOf = (element: ParentNode): string => {
    if (!(element instanceof Element)) return element.textContent ?? "";
    const cached = snippets.get(element);
    if (cached !== undefined) return cached;
    let text = "";
    const tag = element.tagName.toUpperCase();
    if (skippedTags.has(tag)) text = "";
    else if (
      tag === "INPUT" &&
      ((element as HTMLInputElement).type === "button" ||
        (element as HTMLInputElement).type === "submit")
    )
      text = (element as HTMLInputElement).value;
    else if (element.childElementCount === 0) text = element.textContent ?? "";
    else {
      for (const child of element.childNodes) {
        if (child instanceof Element) text += textOf(child);
        else if (child.nodeType === Node.TEXT_NODE) text += child.nodeValue ?? "";
      }
    }
    snippets.set(element, text);
    return text;
  };
  const matcher = (match: TextMatch) => {
    if (match.flags !== undefined) {
      const pattern = new RegExp(match.text, match.flags);
      return (text: string) => {
        pattern.lastIndex = 0;
        return pattern.test(clean(text));
      };
    }
    const wanted = clean(match.text);
    if (match.exact) return (text: string) => clean(text) === wanted;
    const lower = wanted.toLowerCase();
    return (text: string) => clean(text).toLowerCase().includes(lower);
  };
  const hidden = (el: Element) => {
    const cached = hiddenCache.get(el);
    if (cached !== undefined) return cached;
    let result = false;
    if (el.closest('[aria-hidden="true"],[hidden],template,script,style')) result = true;
    else {
      for (
        let details = el.parentElement?.closest("details:not([open])");
        details;
        details = details.parentElement?.closest("details:not([open])")
      ) {
        if (!details.querySelector(":scope > summary")?.contains(el)) {
          result = true;
          break;
        }
      }
      if (!result) {
        const style = getComputedStyle(el);
        result =
          style.visibility === "hidden" ||
          (el.tagName === "OPTION"
            ? el.closest("select")?.getClientRects().length === 0
            : el.getClientRects().length === 0 && style.display !== "contents");
      }
    }
    hiddenCache.set(el, result);
    return result;
  };
  const attribute = (el: Element, name: string) => el.getAttribute(name) ?? "";
  const label = (el: Element) => {
    const ids = attribute(el, "aria-labelledby").split(/\s+/);
    const named = ids.map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "").join(" ");
    const labels = Array.from((el as HTMLInputElement).labels ?? [], (label) => content(label, el));
    return clean(named) || attribute(el, "aria-label") || labels.join(" ").trim();
  };
  const roles: Record<string, string> = {
    A: "link",
    BUTTON: "button",
    DETAILS: "group",
    TEXTAREA: "textbox",
    SELECT: "combobox",
    OPTION: "option",
    FIELDSET: "group",
    FORM: "form",
    IMG: "img",
    UL: "list",
    OL: "list",
    LI: "listitem",
    TABLE: "table",
    TR: "row",
    TH: "columnheader",
    TD: "cell",
    THEAD: "rowgroup",
    TBODY: "rowgroup",
    NAV: "navigation",
    MAIN: "main",
    ASIDE: "complementary",
    DIALOG: "dialog",
    ARTICLE: "article",
    PROGRESS: "progressbar",
    HR: "separator",
    OUTPUT: "status",
  };
  const inputs: Record<string, string> = {
    button: "button",
    reset: "button",
    submit: "button",
    image: "button",
    checkbox: "checkbox",
    radio: "radio",
    number: "spinbutton",
    search: "searchbox",
    range: "slider",
    hidden: "",
    file: "",
    color: "",
    password: "",
  };
  const role = (el: Element) => {
    const explicit = attribute(el, "role").split(/\s+/)[0];
    if (explicit) return explicit;
    if (/^H[1-6]$/.test(el.tagName)) return "heading";
    if (el.tagName === "INPUT") {
      const input = el as HTMLInputElement;
      return input.list && !["range", "color", "file", "checkbox", "radio"].includes(input.type)
        ? "combobox"
        : (inputs[input.type] ?? "textbox");
    }
    if (el.tagName === "A" && !el.hasAttribute("href")) return "";
    if (
      el.tagName === "SELECT" &&
      ((el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1)
    )
      return "listbox";
    if (el.tagName === "SECTION" && label(el)) return "region";
    return roles[el.tagName] ?? "";
  };
  const content = (el: Element, exclude?: Element, includeHidden = false) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      const obscured = parent?.closest('[aria-hidden="true"],[hidden],script,style');
      if (
        (!obscured || (includeHidden && (obscured === el || !el.contains(obscured)))) &&
        !exclude?.contains(parent ?? null)
      )
        text += node.textContent ?? "";
    }
    return text;
  };
  const name = (el: Element, semantic: string, includeHidden?: boolean) =>
    label(el) ||
    attribute(el, "alt") ||
    (el.tagName === "FIELDSET" ? el.querySelector(":scope > legend")?.textContent : "") ||
    (el.tagName === "TABLE" ? el.querySelector(":scope > caption")?.textContent : "") ||
    (el.tagName === "INPUT" && semantic === "button" ? (el as HTMLInputElement).value : "") ||
    ([
      "heading",
      "button",
      "link",
      "row",
      "cell",
      "columnheader",
      "rowheader",
      "option",
      "tab",
      "menuitem",
      "checkbox",
      "radio",
      "treeitem",
      "switch",
    ].includes(semantic)
      ? content(el, undefined, includeHidden)
      : "") ||
    attribute(el, "title");
  const roleSelectors: Record<string, string> = {
    link: "a[href],[role]",
    button:
      'button,input[type="button" i],input[type="reset" i],input[type="submit" i],input[type="image" i],[role]',
    group: "details,fieldset,[role]",
    textbox: "textarea,input,[role]",
    combobox: "select,input[list],[role]",
    listbox: "select,[role]",
    option: "option,[role]",
    form: "form,[role]",
    img: "img,[role]",
    list: "ul,ol,[role]",
    listitem: "li,[role]",
    table: "table,[role]",
    row: "tr,[role]",
    columnheader: "th,[role]",
    cell: "td,[role]",
    rowgroup: "thead,tbody,[role]",
    navigation: "nav,[role]",
    main: "main,[role]",
    complementary: "aside,[role]",
    dialog: "dialog,[role]",
    article: "article,[role]",
    progressbar: "progress,[role]",
    separator: "hr,[role]",
    status: "output,[role]",
    heading: "h1,h2,h3,h4,h5,h6,[role]",
    checkbox: 'input[type="checkbox" i],[role]',
    radio: 'input[type="radio" i],[role]',
    spinbutton: 'input[type="number" i],[role]',
    searchbox: 'input[type="search" i],[role]',
    slider: 'input[type="range" i],[role]',
    region: "section,[role]",
  };
  const matchSelectors: Record<string, string> = {
    label: "input,select,textarea,button,meter,output,progress,[aria-label],[aria-labelledby]",
    placeholder: "[placeholder]",
    alt: "[alt]",
    title: "[title]",
    text: "*",
  };
  const run = (subSteps: Query[], subRoot: ParentNode): Element[] => {
    let current: ParentNode[] = [subRoot];
    for (const step of subSteps) {
      if (step.type === "index") {
        const item = current.at(step.index);
        current = item ? [item] : [];
        continue;
      }
      if (step.type === "filter") {
        const hasText = step.text && matcher(step.text);
        const hasNotText = step.notText && matcher(step.notText);
        current = current.filter(
          (el) =>
            (!hasText || hasText(textOf(el))) &&
            !hasNotText?.(textOf(el)) &&
            (!step.has || run(step.has, el).length > 0) &&
            (!step.hasNot || run(step.hasNot, el).length === 0),
        );
        continue;
      }
      if (step.type === "or" || step.type === "and") {
        const other = new Set<ParentNode>(run(step.query, subRoot));
        if (step.type === "and") current = current.filter((node) => other.has(node));
        else {
          current = [...new Set([...current, ...other])].sort((a, b) =>
            a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
          );
        }
        continue;
      }
      const hasName = step.type === "role" && step.name ? matcher(step.name) : undefined;
      const matches = step.type === "match" ? matcher(step.match) : undefined;
      const next: Element[] = [];
      for (const parent of current) {
        if (step.type === "css") {
          if (step.css === ".." || step.css === "xpath=..") {
            if (parent instanceof Element && parent.parentElement) next.push(parent.parentElement);
          } else if (step.css.startsWith("xpath=") || step.css.startsWith("../")) {
            const nodes = document.evaluate(
              step.css.startsWith("xpath=") ? step.css.slice(6) : step.css,
              parent,
              null,
              XPathResult.ORDERED_NODE_ITERATOR_TYPE,
            );
            for (let node = nodes.iterateNext(); node; node = nodes.iterateNext())
              if (node instanceof Element) next.push(node);
          } else {
            const visible = step.css.includes(":visible");
            next.push(
              ...Array.from(parent.querySelectorAll(step.css.replaceAll(":visible", ""))).filter(
                (element) => !visible || !hidden(element),
              ),
            );
          }
          continue;
        }
        if (step.type === "role") {
          const candidates = [...parent.querySelectorAll(roleSelectors[step.role] ?? "[role]")];
          next.push(
            ...candidates.filter((element) => {
              if (role(element) !== step.role) return false;
              if (
                step.options.level !== undefined &&
                Number(attribute(element, "aria-level") || element.tagName.slice(1)) !==
                  step.options.level
              )
                return false;
              for (const field of ["checked", "selected", "expanded"] as const) {
                if (
                  step.options[field] !== undefined &&
                  (attribute(element, `aria-${field}`) === "true" ||
                    Boolean((element as unknown as Record<string, unknown>)[field])) !==
                    step.options[field]
                )
                  return false;
              }
              if (hasName && !hasName(name(element, step.role, step.options.includeHidden)))
                return false;
              return step.options.includeHidden || !hidden(element);
            }),
          );
          continue;
        }
        if (step.type !== "match" || !matches) continue;
        const candidates = [...parent.querySelectorAll(matchSelectors[step.attribute] ?? "*")];
        if (step.attribute === "text" && parent instanceof Element) candidates.unshift(parent);
        const matching = candidates.filter((element) => {
          if (step.attribute === "label")
            return matches(label(element) || attribute(element, "title"));
          const value =
            step.attribute === "text" ? textOf(element) : attribute(element, step.attribute);
          return Boolean(value) && matches(value);
        });
        // In document order a matching descendant, if any, is the next match.
        for (const [index, element] of matching.entries()) {
          const following = matching[index + 1];
          if (step.attribute === "text" && following && element.contains(following)) continue;
          next.push(element);
        }
      }
      current = [...new Set(next)];
    }
    return current.filter((node): node is Element => node instanceof Element);
  };
  return run(steps, root);
}

const selectSymbol = 'Symbol.for("play0.select")';
export const missingSelectError = "__play0_missing_select__";
export const selectInstallScript = `globalThis[${selectSymbol}] ??= (${select.toString()});`;
export function selectCall(stepsJson: string) {
  return `(globalThis[${selectSymbol}] ?? (() => { throw Error("${missingSelectError}"); })())(${stepsJson})`;
}
