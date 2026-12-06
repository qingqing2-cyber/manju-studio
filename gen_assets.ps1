param([string]$OutDir)
$ErrorActionPreference = 'Continue'
$rows = @(
  @('char_002','pixel art game character sprite, full body standing chibi anime girl, long dark-blue hair with water ripple clips, blue water-pattern school uniform, calm observant expression holding a notebook, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_003','pixel art game character sprite, full body standing chibi anime boy, silver-green short hair, green wind-emblem school jacket, protective serious expression, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_004','pixel art game character sprite, full body standing chibi anime girl, golden blonde hair, white and gold school uniform with light emblem, gentle bright smile, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_005','pixel art game character sprite, full body standing chibi anime boy, spiky purple hair, violet school jacket with lightning bolt emblem, energetic confident grin, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_006','pixel art game character sprite, full body standing chibi anime girl, long black hair, dark navy school uniform with shadow emblem, cool reserved expression, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_007','pixel art game character sprite, full body standing chibi anime girl, red twin-tail hair, red-orange school uniform with flame trim, cheerful warm smile, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_008','pixel art game character sprite, full body standing chibi anime girl, teal short hair, blue sailor school uniform, confident smirk, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_009','pixel art game character sprite, full body standing chibi anime boy, light brown hair, green sports school jacket, friendly open smile, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_010','pixel art game character sprite, full body standing chibi anime boy, bright gold hair, white and gold blazer, confident determined expression, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_011','pixel art game character sprite, full body standing chibi anime boy, dark purple hair, violet armored school jacket, stern focused expression, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('char_012','pixel art game character sprite, full body standing chibi anime girl, short black hair with red streak, black school uniform with red trim, mysterious calm expression, simple flat colors, clean thick dark outline, plain solid pure white background, single character centered, no text, no watermark, front facing','3:4'),
  @('bg_clocktower','pixel art background scenery, old school clock tower at dusk, warm orange sky, silhouette of a tower with a large clock face, distant campus buildings, no people, no text, no watermark, wide landscape','16:9'),
  @('bg_library','pixel art background scenery, school library interior, tall bookshelves, warm wooden desks, sunlight through tall windows, floating dust motes, no people, no text, no watermark, wide landscape','16:9'),
  @('bg_oldbuilding','pixel art background scenery, old school building corridor, worn wooden floor, tall windows, ivy on walls, mysterious atmosphere, no people, no text, no watermark, wide landscape','16:9'),
  @('bg_playground','pixel art background scenery, school playground sports field, running track, goal posts, afternoon sky, no people, no text, no watermark, wide landscape','16:9'),
  @('bg_lab','pixel art background scenery, school science laboratory, beakers and glassware on benches, blue green glowing liquids, chalkboard, no people, no text, no watermark, wide landscape','16:9'),
  @('bg_starclock','pixel art background scenery, star clock courtyard garden at night, stone clock pedestal glowing, starry sky, mysterious magical atmosphere, no people, no text, no watermark, wide landscape','16:9')
)
foreach ($r in $rows) {
  $out = Join-Path $OutDir ($r[0] + '_raw.png')
  Write-Output ("GEN " + $r[0])
  node scripts/canvas-gen.mjs gen --prompt $r[1] --ratio $r[2] --out $out 2>&1 | Select-Object -Last 3
}
Write-Output "ALL_DONE"
