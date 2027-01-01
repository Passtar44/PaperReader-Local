#!/bin/sh
# Produce an unsigned APK without downloading Gradle dependencies. Nothing is installed.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
: "${ANDROID_HOME:?Set ANDROID_HOME to your Android SDK with platform 36 and build-tools 36.0.0}"
BT="${ANDROID_HOME}/build-tools/${ANDROID_BUILD_TOOLS:-36.0.0}"
PLATFORM="$ANDROID_HOME/platforms/android-36/android.jar"
MAIN="$ROOT/android/app/src/main"
test -f "$MAIN/assets/reader/VERSION" && test -f "$MAIN/jniLibs/arm64-v8a/libtailcat_exec.so" || { echo 'Run tools/prepare_assets.py --android-tailcat ARCHIVE first.' >&2; exit 1; }
B=$(mktemp -d); trap 'rm -rf "$B"' EXIT
mkdir -p "$B/classes" "$B/dex" "$B/add/lib/arm64-v8a" "$ROOT/android/build"
python3 - "$MAIN/AndroidManifest.xml" "$B/AndroidManifest.xml" <<'PY'
from pathlib import Path
import sys
s=Path(sys.argv[1]).read_text().replace('<manifest xmlns:android=', '<manifest package="org.paperreader.local" xmlns:android=').replace('android:name=".MainActivity"','android:name="com.paperreader.mobile.MainActivity"').replace('android:allowBackup="false"', 'android:allowBackup="false" android:extractNativeLibs="true"')
Path(sys.argv[2]).write_text(s)
PY
"$BT/aapt2" compile --dir "$MAIN/res" -o "$B/resources.zip"
"$BT/aapt2" link -I "$PLATFORM" --manifest "$B/AndroidManifest.xml" --min-sdk-version 26 --target-sdk-version 35 --version-code 1 --version-name "0.1.0-public" -A "$MAIN/assets" -o "$B/unpacked.apk" "$B/resources.zip"
javac --release 17 -cp "$PLATFORM" -d "$B/classes" "$MAIN"/java/com/paperreader/mobile/*.java
(cd "$B/classes"; jar cf "$B/classes.jar" .)
"$BT/d8" --min-api 26 --lib "$PLATFORM" --output "$B/dex" "$B/classes.jar"
cp "$B/dex/classes.dex" "$B/add"
cp "$MAIN/jniLibs/arm64-v8a/libtailcat_exec.so" "$B/add/lib/arm64-v8a/"
(cd "$B/add"; zip -q "$B/unpacked.apk" classes.dex lib/arm64-v8a/libtailcat_exec.so)
"$BT/zipalign" -f -p 4 "$B/unpacked.apk" "$ROOT/android/build/PaperReader-unsigned.apk"
echo "Created android/build/PaperReader-unsigned.apk. Sign it with your own key before installing."
