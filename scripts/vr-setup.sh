#!/bin/sh
# One-time setup for voice in VR: the whisper.cpp speech recogniser and its model.
set -e

MODEL_DIR="$(dirname "$0")/../tools/whisper"
MODEL="$MODEL_DIR/ggml-large-v3-turbo-q5_0.bin"
MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin"

if command -v whisper-server >/dev/null 2>&1; then
  echo "whisper-server is installed."
elif command -v brew >/dev/null 2>&1; then
  echo "Installing whisper.cpp with Homebrew..."
  brew install whisper-cpp
else
  echo "whisper-server was not found, and neither was Homebrew to install it."
  echo "Install whisper.cpp (https://github.com/ggml-org/whisper.cpp) so that 'whisper-server' is on your PATH."
  exit 1
fi

if [ -f "$MODEL" ]; then
  echo "The speech model is already downloaded."
else
  echo "Downloading the speech model (about 550 MB)..."
  mkdir -p "$MODEL_DIR"
  curl -L --fail --progress-bar -o "$MODEL.part" "$MODEL_URL"
  mv "$MODEL.part" "$MODEL"
fi

echo "Voice is ready. Start the game for a headset with: npm run vr"
