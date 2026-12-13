# Bingo audio clips

Put the authorized Amharic voice clips in `calls/`:

- `1.mp3` through `75.mp3`: the corresponding B-I-N-G-O number announcement
- `start.mp3`: round-start announcement
- `bingo.mp3`: winner announcement

Number calls play only the corresponding local human recording; they do not
substitute a generated voice if a number clip is missing. Round-start and Bingo
announcements try their local clips first, then Google Translate Amharic TTS,
then the device's `am-ET` Web Speech voice. Use the speaker button to mute or
enable announcements. The clip binaries are not included in this repository.
