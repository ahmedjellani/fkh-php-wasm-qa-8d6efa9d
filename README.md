# PHP 8.4.29 WebAssembly QA build recipe
Public compiler-build-only repository. No website source, credentials, student data,
deployment scripts, or production services are present. Manual GitHub Actions run
on the standard Ubuntu runner. This repository does not deploy any website.

Source: Sean Morris php-wasm (commit dcd79d8d9d37ceafe7e686d38667d6df789df4fc).
The compatibility patch is rebased from its PHP 8.4.1 patch onto the official
PHP 8.4.29 distribution. Two contexts changed: Zend fiber minimum stack size and
tokenizer symbol visibility. Existing non-Emscripten ASAN correction and updated
tokenizer failure handling are retained. Other upstream patch changes are retained.
See licenses directory for PHP and upstream notices. The new build recipe and
synthetic smoke checks may be used under Apache-2.0; modified PHP source remains
subject to its underlying licenses. No certification of license completeness or
runtime security is given. CI artifact is unapproved QA output only.
