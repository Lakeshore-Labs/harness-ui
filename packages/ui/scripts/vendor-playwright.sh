#!/bin/sh
# Re-copies Playwright's page snapshot code and keyboard layout (pure DOM and data, Apache-2.0) at a
# pinned release into src/vendor/playwright, as upstream wrote it but for the edits below, each
# checked to have applied.
# To update: change TAG, run, and review the diff.
set -eu
TAG=v1.65.1
cd "$(dirname "$0")/../src/vendor/playwright"
base=https://raw.githubusercontent.com/microsoft/playwright/$TAG/packages
for f in ariaSnapshot ariaSnapshotDistiller roleUtils domUtils; do
  curl -fsSL "$base/injected/src/$f.ts" -o "injected/$f.ts"
done
for f in ariaSnapshot ariaSnapshotRenderer stringUtils cssTokenizer yaml; do
  curl -fsSL "$base/isomorphic/$f.ts" -o "isomorphic/$f.ts"
done
# Playwright's US keyboard layout (key names, codes, shifted keys), as its keyboard.press reads it.
mkdir -p server
curl -fsSL "$base/playwright-core/src/server/usKeyboardLayout.ts" -o server/usKeyboardLayout.ts

# edit FILE PERL: one substitution on FILE (whole file as one string); fails unless it applied.
edit() {
  before=$(cksum < "$1")
  perl -0pi -e "$2" "$1"
  [ "$(cksum < "$1")" != "$before" ] || { echo "edit did not apply to $1: $2" >&2; exit 1; }
}

# Upstream's path alias @isomorphic/* is the copies here.
for f in injected/*.ts; do perl -pi -e "s#'\@isomorphic/#'../isomorphic/#g" "$f"; done

# Edited: Playwright's own global options (setGlobalOptions) also say which elements the snapshot
# leaves out entirely (harness-ui: the chat's own UI and what a host marks private) and which
# fields' values are secret. They are read where the tree is walked and where names are computed,
# so neither an excluded element's text nor a secret value reaches any node or name.
edit injected/domUtils.ts 's#type GlobalOptions = \{\n  browserNameForWorkarounds\?: string;\n\};#type GlobalOptions = {\n  browserNameForWorkarounds?: string;\n  // Edited: harness-ui page tools.\n  excluded?: (element: Element) => boolean;\n  secret?: (element: Element) => boolean;\n};\n// Edited: harness-ui page tools.\nexport const isExcludedElement = (element: Element) => !!globalOptions.excluded?.(element);\nexport const isSecretElement = (element: Element) => !!globalOptions.secret?.(element);#'
edit injected/ariaSnapshot.ts "s#(import \{ computeBox, getElementComputedStyle, isElementVisible)( \} from './domUtils';)#\1, isExcludedElement\2#"
edit injected/ariaSnapshot.ts 's#(    const element = node as Element;\n)#\1    if (isExcludedElement(element)) // Edited: harness-ui page tools.\n      return;\n#'
edit injected/roleUtils.ts "s#(isListBoxSelect, isVisibleTextNode, parentElementOrShadowHost)( \} from './domUtils';)#\1, isExcludedElement, isSecretElement\2#"
edit injected/roleUtils.ts 's#(function getTextAlternativeInternal\(element: Element, options: AccessibleNameOptions\): CompositeString \{\n)#\1  if (isExcludedElement(element)) // Edited: harness-ui page tools.\n    return emptyCompositeString();\n#'
edit injected/roleUtils.ts 's#(    if \(!isOwnLabel && !isOwnLabelledBy\) \{\n)#\1      if (isSecretElement(element)) { // Edited: harness-ui page tools.\n        options.visitedElements.add(element);\n        return emptyCompositeString();\n      }\n#'
# Edited: the node-to-element link is exported, so the page tools can mask a secret field's own value.
edit injected/ariaSnapshot.ts 's#\nfunction ariaNodeElement\(#\n// Edited: exported for harness-ui page tools.\nexport function ariaNodeElement(#'
echo "$TAG" > VERSION
