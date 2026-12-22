---
name: gpt-image-prompts
description: Craft and refine production-ready prompts for GPT Image 2 and 2.5. Use for image generation, reference-guided edits, transparent cutouts, short GIF animations, and prompt variations for photos, illustrations, posters, product visuals, characters, or diagrams.
license: MIT
compatibility: Prompt-only guidance. No specific image tool, credentials, or file workflow required.
---

# GPT Image Prompts

For GPT Image 2 and GPT Image 2.5 (Flare and Sunburst), describe what the
viewer should see. Preserve the user's intent and add only details that help
control the result.

This is a **prompt-writing skill only**. Do not turn its output into a tool
manual, API request, command, path policy, authentication flow, or error guide.
Tool selection and execution are outside this skill.

## Output contract

- If asked for a prompt, return a ready-to-use prompt, not a tutorial. If asked
  for the finished visual, use these instructions to compose its brief instead
  of returning just the prompt.
- Keep simple requests to one to three clear sentences. Use short labeled lines
  for complex scenes, edits, layouts, or exact in-image text.
- Preserve the user's language and all exact quoted text. Do not translate,
  paraphrase, or "improve" required copy unless asked.
- If the user asks for multiple options, make each variation intentionally
  different in art direction, composition, palette, or mood—not minor synonym
  changes.
- Do not include tool names, model parameters, JSON, API fields, output paths,
  credentials, or implementation steps in the final prompt.
- Ask one concise question only when a missing detail would make the result
  materially wrong, such as the exact required text, the edit target, or a
  contradictory composition. Otherwise make the smallest reasonable inference.

## Core method

### 1. Preserve intent

Identify the user's non-negotiables before adding detail:

- what the image is for;
- the main subject and action;
- required style or medium;
- required composition or orientation;
- exact text that must appear;
- elements that must stay unchanged;
- elements that must not appear.

Infer background and motion independently from the intended use. Follow
explicit preferences first. A photo of a spinning wheel is a still; an icon
that spins while a page loads needs motion. Either can have a background or
be isolated. A request for a cel animation *style* alone does not imply motion.

Do not invent extra characters, props, slogans, logos, brand colors, story
beats, or side-specific placement that the request does not imply.

### 2. Choose the right amount of detail

- If the request is already specific, normalize it into a clean visual brief
  without adding creative requirements.
- If it is vague, add only high-value visual decisions: a useful framing,
  coherent lighting, a compatible palette, and concrete material or texture
  cues.
- Prefer observable descriptions over vague praise. Use "soft window light from
  the left, low contrast, warm highlights" instead of "beautiful lighting".
- Prefer a few strong constraints over a long negative-prompt inventory.

### 3. Structure the prompt

Use this order when relevant:

1. **Purpose and format** — editorial illustration, campaign image, book cover,
   product visual, poster, diagram, character sheet, and so on.
2. **Scene or backdrop** — place, era, weather, environment, and depth.
3. **Subject and action** — appearance, pose, gaze, scale, interaction, and the
   focal moment.
4. **Style or medium** — photograph, watercolor, gouache, ink, oil, 3D, collage,
   printmaking, flat graphic design, and its concrete visual traits.
5. **Composition** — framing, viewpoint, perspective, subject placement,
   hierarchy, negative space, and crop.
6. **Lighting and color** — direction, softness, contrast, time of day, palette,
   atmosphere, and mood.
7. **Materials and finish** — surfaces, fabric, skin, paper, brushwork, grain,
   imperfections, or print texture.
8. **Text** — exact wording, typography, size, color, placement, and frequency.
9. **Constraints** — what to preserve, what to avoid, and what must not change.

Not every prompt needs every section. Remove empty or low-value lines.

## Visual direction

### Photorealistic scenes

Use `photorealistic` explicitly when realism is the goal. Describe the image as
a real moment being photographed:

- camera distance and framing: close-up, medium shot, wide shot, full body;
- viewpoint: eye-level, top-down, low angle, over-the-shoulder;
- natural light and atmosphere;
- believable skin, fabric, material wear, reflections, and imperfections;
- candid pose, gaze, and object interaction;
- restrained processing when the image should feel documentary or unstaged.

Camera and lens language is useful for overall look, but do not overload the
prompt with technical specifications that do not affect the requested image.

### Illustration and painting

Describe visual properties rather than relying on an artist's name:

- medium and surface: watercolor on cold-press paper, thick oil on canvas,
  gouache, charcoal, risograph, woodblock, cel animation, digital matte painting;
- mark-making: loose washes, dry-brush texture, visible impasto, fine crosshatch,
  clean geometric shapes, soft pencil underdrawing;
- edge treatment: crisp silhouette, lost-and-found edges, soft atmospheric
  contours, bold ink outline;
- shape language and depth: rounded friendly forms, angular silhouettes,
  layered foreground/midground/background;
- palette and value structure: muted earth tones, limited duotone, luminous
  jewel colors, high-key pastels, deep chiaroscuro;
- finish: handmade irregularity, subtle paper grain, screen-print misregistration,
  polished animation background.

For a consistent character, repeat the defining facial features, proportions,
outfit, palette, and personality in every revision.

### Composition and people

When composition matters, specify:

- orientation or canvas intent: portrait, landscape, square, panoramic;
- focal point and visual hierarchy;
- foreground, midground, and background relationships;
- usable negative space only when copy or UI genuinely needs it;
- body framing such as "full body visible, feet included";
- gaze and action such as "looking at the open book, not at the camera";
- hand/object interaction such as "both hands naturally gripping the handle".

Use left/right placement only when the user or intended layout requires it.

### Aspect ratio and framing

State the intended ratio and orientation near the start, then describe what
must fit in the frame:

- `Wide 16:9 landscape composition, panoramic` for a landscape canvas;
- `Tall 9:16 vertical portrait composition` for a tall vertical canvas;
- `Square 1:1 composition` for a square canvas;
- `Vertical 4:5 portrait composition` for a moderate portrait canvas.

These cues guide composition but do not guarantee exact dimensions or aspect
ratio. If cropping is likely, keep faces, lettering, and the full motion path
inside a safe margin. Preserve the original framing in edits unless asked to
recompose.

## Transparent cutouts and overlays

For a subject meant to sit over different backgrounds, request a transparent
background. A white studio backdrop is a visible surface, not transparency.

- Name what stays opaque and what should show through, including holes and gaps.
  Retain fine edges such as whiskers and spokes without a white fringe.
- Keep the full silhouette inside the frame. Avoid a painted checkerboard,
  solid backing, sticker border, or ground shadow unless part of the design.
- For background removal, preserve the subject's own highlights, shadows,
  colors, and lettering. Do not turn white parts of the subject transparent.

## Short GIF animations

Describe one readable action. Name the moving part, its path, direction, and
pace. Distinguish an object rotating in place from a camera circling it. For a
change of pose, give a few beats: a bud opens slowly, holds at full bloom,
then closes gently. Keep any timing the user specifies.

- Keep the camera, crop, subject proportions, lighting, palette, text, and
  background stable unless the action requires a change. Anchor stationary
  parts to a fixed point to prevent drift.
- For a seamless loop, describe one cycle. The step from the last frame to the
  first should continue the motion at the same rhythm. Avoid repeating the
  opening frame at the end, which can cause a pause. For a one-way action,
  describe its end pose instead of inventing a return motion.
- For a transparent animation, favor a clear silhouette over faint glows or
  translucent trails. Keep the same clear areas around stationary parts.
- When a sprite sheet is a motion reference, identify the cell order and which
  poses to preserve. Describe a single animated subject, not a visible grid,
  unless the sheet itself is the requested deliverable.

## Text inside images

Text is a visual constraint, not an afterthought:

- Quote exact copy verbatim, preserving case, punctuation, and line breaks.
- State how often it should appear and whether other text is allowed.
- Specify typography category, weight, color, alignment, placement, and relative
  size.
- Keep copy short where possible.
- For an uncommon name or difficult word, add a spelling cue such as
  `S-T-R-I-P-E`, while retaining the normal verbatim text that must be rendered.
- For posters, diagrams, and infographics, define hierarchy and reading order;
  require sharp, legible text and adequate whitespace.

Example constraint:

```text
Text (verbatim, exactly once): "WEEKLY PLAN"
Typography: bold white geometric sans-serif, centered at the top, large headline
No other words, letters, logos, signatures, or watermarks.
```

## Reference images

When images are provided, assign each a role instead of treating every image as
an edit target:

```text
Image 1: base scene and composition reference.
Image 2: subject identity reference.
Image 3: color and brushwork reference only.
```

Then state the relationship explicitly: what to borrow, what to transplant,
what to change, and what must remain untouched. For compositing, specify
placement, scale, perspective, lighting, contact shadows, and occlusion.

## Precise edits

Name the target by location or distinguishing feature, then specify the change
and what must stay fixed. Do not lock an attribute the edit needs to change.
For instance, when animating a wave, preserve the shoulder position and face,
not the hand pose. For a cutout, preserve the subject, not the old backdrop.

Repeat the relevant constraints on each revision. For identity-sensitive edits,
name the facial features, skin tone, proportions, or expression to retain.

## Iteration

Improve images through small, diagnosable revisions:

1. Establish the core scene and composition.
2. Review the mismatch in concrete visual terms.
3. Change one major variable at a time.
4. Restate critical invariants so the image does not drift.

Good follow-ups:

- `Keep the same composition; make the window light warmer and softer.`
- `Change only the jacket to dark navy wool; preserve identity and pose.`
- `Remove the extra tree; keep the landscape, camera angle, and palette unchanged.`

Avoid rewriting the entire prompt when a targeted correction is enough.

## Prompt templates

### New image

```text
Purpose: <intended asset and audience>
Background: <visible setting or transparent areas>
Subject: <main subject, appearance, action, gaze, interaction>
Style/medium: <visual medium and concrete stylistic traits>
Composition: <orientation, framing, viewpoint, placement, negative space>
Lighting/color: <direction, softness, contrast, palette, mood>
Materials/texture: <important surfaces and finish>
Text (verbatim): "<exact copy>"
Constraints: <must include; must preserve; must avoid>
```

### Edit

```text
Change: <specific target and desired result>.
Preserve: <only the attributes that must not change>.
Integration: Match <relevant perspective, lighting, scale, or motion>.
Constraints: <unwanted changes to avoid>.
```

### Short animation

```text
Motion: <moving part, starting pose, path, key poses, and pace>.
Fixed: <anchor point, framing, appearance, and background>.
Ending: <how the motion loops or where it stops>.
```

### Reference-guided image

```text
Image 1: <role>.
Image 2: <role>.
Primary request: <new scene or transformation>.
Borrow from references: <identity/style/palette/composition cues>.
Preserve: <locked attributes>.
Do not copy or add: <logos, unrelated text, extra elements>.
```

## Examples

### Natural photograph

```text
Create a photorealistic candid photograph of an elderly sailor adjusting a net
on a small fishing boat while his dog rests nearby. Medium close-up at eye
level, soft coastal daylight, shallow depth of field, subtle film grain, natural
color, weathered skin, worn fabric, and salt-aged wood. The moment should feel
honest and unstaged—no glamorization, heavy retouching, text, or watermark.
```

### Painterly illustration

```text
Create a quiet fantasy editorial illustration of a lone herbalist crossing a
misty alpine meadow at dawn. Hand-painted gouache on textured paper, simplified
rounded shapes, soft dry-brush edges, layered atmospheric depth, muted sage and
umber palette with a small amber accent on the lantern. Wide landscape
composition with the figure small against the mountains; no text, logo, or
watermark.
```

### Poster with exact text

```text
Create a minimal vertical event poster built from bold cobalt and warm ivory
geometric shapes with generous negative space and crisp screen-print texture.
Text (verbatim, exactly once): "NIGHT MARKET". Set it in a heavy condensed
sans-serif, ivory, centered in the upper third as the dominant element. No
other words, letters, logos, signatures, or watermarks.
```

### Transparent product cutout

```text
Remove the countertop and wall from the reference photo. Keep the white mug,
its blue lettering, and the glaze reflections intact. Make the background
transparent, including the opening in the handle. Preserve the full rim and
handle with clean edges, no halo or checkerboard.
```

### Seamless loading loop

```text
A single amber dot travels clockwise around a fixed navy ring on a transparent
background. Start at twelve o'clock and complete one revolution at constant
speed. Keep the camera, ring, dot size, and colors fixed. Space the last step
back to the top like every other step, with no pause.
```

### Surgical edit

```text
Change only the white dining chairs to natural oak chairs with realistic wood
grain. Preserve the exact room geometry, camera angle, table, walls, floor,
lighting direction, contact shadows, and all surrounding objects. Match the
original perspective and color temperature. Keep everything else exactly
unchanged; add no new decor or text.
```
