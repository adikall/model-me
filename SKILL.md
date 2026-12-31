---
name: model-me
description: Use a Model Me library to keep characters consistent across tools and sessions. Use when the user names a character, a shoot or a project of theirs, asks you to continue a scene, start a new one, or save, fix, rename, remove or take out saved characters, images, videos or voice clips.
---

# Using a Model Me library

Model Me remembers characters, their reference files and their scenes. It does not generate,
describe, recognise or judge anything: you describe, tag, choose and generate in your own
tools, and it keeps what you save. Every tool description stands on its own; this page is
the same guidance in one place.

If the library is not connected yet, add its address as a remote MCP server and start the
sign-in: your user presses Allow in their browser. There is no key to ask for.

Files never pass through a tool. You ask for a command and run it where the file is:

- **To save**, call `upload_prepare` with the names of the files, up to 20. It returns an upload id and one
  command with a line of `curl` for each file; run all lines together in the folder they are in, or put a path in place of `./`. In
  PowerShell set `windows: true`. Each line ends with the HTTP status and the name: 201 arrived, anything else did
  not. Send only those again, with the same `upload` and their names. Then `reference_save` takes the upload id and
  calls each file by that name. A photo in HEIC, the usual one from an iPhone, has to be turned into a JPEG first.
- **To fetch**, call `download_prepare` with the references you chose. It returns one command with a line of `curl` for each
  file, to be run together; in PowerShell set `windows: true`. Each line prints the HTTP status, the name and the size: 200 and the `sizeBytes` of
  the answer mean that the whole file arrived. Ask again only for the others. The command writes into the folder you run it in, under a name such as `mina-park_identity_img-2037_ref_01….webp` or
  `mina-park_pink-gallery_final-07_ref_01….webp`: who it shows, whether it defines them or belongs to a shoot, its own name and the
  reference id. You may change it after `-o`, but keep the `ref_` part: `library_search` finds the file by it.

Each address works for one file, once, within ten minutes; while one file of an upload is arriving, the others
keep their time. After a failed try ask again. Do not show or store the address. If you cannot run commands, ask
the user to run the command and tell you what it printed. A file that arrived waits a day to be saved, unless the
operator chose otherwise. Never put a path, a link, file contents or a key into a
tool call.

An agent that was given a key can use the file command instead, with `MODEL_ME_URL` and
`MODEL_ME_KEY` in its environment: `model-me-file upload ./photo.jpg ./voice.wav` prints the upload id,
`model-me-file download ref_… ./photo.jpg` writes the file.

If a tool answers that a permission is missing, your user allowed reading only. Say so; do not
look for a way around it.

## 1. Inspect first

- Call `library_search` with the name or a few words before anything else. It returns the
  stable ids every other tool takes, and enough about each reference (description, tags,
  characters, media type, dimensions or duration, origin, scene, version) to choose without
  downloading.
- A file with `ref_…` in its name came from this library. `library_search` with that id, or with the whole file name,
  finds it, also after the character or the scene got another name.
- `character_inspect` shows one character: aliases, scenes, and how many identity and
  context references it has.
- Nothing is picked for you. If a name fits several characters or scenes you get every
  candidate (`needs_disambiguation`): ask the user, do not guess.
- When more match than one answer holds, it says so. Repeat `library_search` with
  `nextCharacterCursor` as `characterCursor` (likewise for scenes and references) until it is
  null. `candidateCount` larger than the list means the same: search for the name.
- Without words and filters `library_search` lists everything: characters, oldest first; scenes, projects and
  references, newest first. `query`, `characterIds`, `sceneId` and `project` narrow all four
  lists; role, origin, media type, tags and `unlabelled` narrow the references only.
- `main: true` at a character marks the file the user wants followed for them. A search keeps its order, so that file can stand
  anywhere in the list. In `reference_retrieve` it comes first and says so in its `usage`.
- The filter `tags` wants the whole value: `cream dress` does not find `cream dress, cream flats`. `query` finds a part.
- One search is enough for a person and a shoot: `Ilse street week` lists Ilse, the scene and the files that have all
  three words.
- `not_found` means that nobody has exactly that name or alias. Search for a part of it: Mina finds Mina Park. When you create a
  character, give the other names they go by as `aliases`, such as the first name.
- Only create a character or scene after a search shows it does not exist. A character can be a person, an animal or anything
  else that comes back, and its name comes from the user, never from you.

## 2. Reuse existing terms

Tags are a free category and value, such as `outfit` / `cream dress`. There is no preset
list, so the library stays searchable only if agents use the same words. Before tagging,
call `tags_in_use` (for the workspace or for one character) and reuse the categories and
values already there. Add a new term only when nothing fits.

## 3. Save with a description and tags

Send the files (`upload_prepare`), then call `reference_save` once with the upload id and all of them, in the
order they were made: the last picture or video of a scene is its latest frame. All are saved or none, and when something is
wrong the answer names every wrong entry. Describe each file while you can still see it: several smaller
saves are as good as one large one. Each file has:

- its **name**, as you sent it. It is kept as the file name, so that somebody who remembers it finds the file. If you
  converted the file first, give the name it had before as `fileName`, such as `IMG_2041.HEIC`;
- a **description** a later agent could choose by without seeing the file;
- **tags** for what is true of the whole file: shot type, lighting, location;
- under each character, **that character's own tags**: whatever two people in one picture could
  differ in, such as outfit, hair, expression, pose and view. What somebody wears is one outfit in one value: cream dress, cream flats. When a
  value in use means the same outfit, take that one, even if it says less. In a shared photo this keeps one
  person's outfit from being attached to the other. Of somebody who is no character yet, say it in the description. Leave out
  somebody of whom only a hand or the like shows and name them in the description, or the next picture takes their hair and clothes from this file.
  If the user has said who it is, tell them that you left that person out, and why;
- the **origin** (`captured` from reality, `generated` by a model, or `unknown` when nobody has said: do not guess and do not hold the
  save up, `reference_correct` can set it later) and, if it belongs to a shoot, the **scene**.

## 4. Identity versus scene

- A **primary identity** reference defines who a character is: a trusted likeness, a voice.
  Say `primary_identity` only when the user means it, or for the first clear picture of a new character, also one that a model made.
  A character may have several.
- One of them can be the **main** photo, one the main video and one the main voice. Set `main: true` beside
  `role: primary_identity` for the one file that the user or their notes single out, in whatever words, as the one to follow for the face or
  voice. The user decides, never you; other trusted files get only the role. `reference_retrieve` returns it first, and the face or the voice
  follows it where files differ; hair, clothes and place still come from where `usage` says. Without a main file the newest come first: you can
  tell the user, who decides. The file that had the mark loses it and keeps its role, and `noLongerMain` gives its new version. `main: false` in `reference_correct` takes the mark off.
- Everything else is **secondary context**: an outfit, a pose, a frame from a shoot. A role
  you leave out is saved as secondary, whatever the origin, and the answer says so. Identity
  is never set by accident.
- A **scene** is one shoot whose frames should match each other. Its **anchor** is the one
  reference later frames should match. When pictures clearly come from one shoot that has no scene yet, with the same
  place and light, define one, name it after what can be seen, such as Red curtain, and tell the user, who can have it renamed. Other clothes do not make it another shoot.
  When only a plain background is the same, ask the user. Saving never changes an anchor; only
  `scene_anchor_set` does. The user's choice decides and you carry it out: once the user has
  picked a picture that the rest of the shoot should follow, set it without another question.
  Replace an anchor only when the user wants the scene to follow another picture.

## 5. New shoot versus continuing

Tell `reference_retrieve` which job it is:

- `continue_scene` with the scene id returns each character's identity references, that
  scene's anchor and its newest picture or video (`previousFrame`). Read the `usage` of each. The anchor is what the scene follows:
  place, light, colours, photographic style and aspect ratio come from it, and without an anchor from the newest picture or video
  or, when that shows only a detail or an object, from a fuller one, as the `usage` of `previousFrame` says.
  If your generator does not offer that aspect ratio, take the nearest one. Angle, distance and pose are the new picture's own. All of it holds unless the user says otherwise.
  Exactly one file says for each character that hair and everything they wear and carry come from it, and the others name that file.
  Clothes come from the newest picture you saved of somebody, until the user chooses again which picture the shoot follows. A picture that the
  user added on their library page never changes the clothes of somebody whom the chosen picture shows, however late it came in. When the user wants
  the clothes of the anchor back, set it again with `scene_anchor_set`. For no other reason set the same one again: hair and clothes then come from it until a
  newer picture is saved by an agent.
  When the newest one shows somebody else, the character has `lastInScene`: their own newest picture or video of the scene. Never copy its pose: the next picture is a new moment.
  `usage` also names whom of those you asked for a file does not show, so that nothing of what they wear is taken from it, and whoever else is in
  it, to keep out of the new picture. What one file cuts off or hides comes from another one: shoes from one that shows the same clothes, the floor from
  one that shows the same place. If none does, choose it yourself and tell the user.
  When no file of the scene shows a character, `nextStep` says so, also with `ready`: ask the user what they wear, if they have not said it. When they name clothes, look for a
  saved picture that shows them. Take the clothes from it, but not its place, its light or anybody else in it.
  A recording says nothing about what can be seen, also when it was saved last or is the anchor. In a scene that holds only recordings
  `previousFrame` is the newest of them: before a picture or a video ask the user which place, light and clothes it should have.
  Two characters with one name have their ids behind it. A portrait that also leads the scene says so: then what stands there counts.
- `new_scene` returns identity references only, no anchor and no frame. After the main one, those that
  belong to no scene come first.

Every identity file is there for who the character is, and its `usage` says so. It still shows
an outfit and a place, whichever shoot it comes from: leave out its outfit, accessories, setting,
lighting and mood unless the user asks for them. For a continued scene it points to the file that says where hair and clothes come from.

`trustedFiles` says how many identity files each character has per media type; a voice alone is
no likeness for a picture. `incomplete` instead of `ready` means that a character has none, or
that the scene has nothing to continue from. `nextStep` says which. Show the user the other files
of that character, let the user decide which one may define the character, and only then set it
with `reference_correct`.

Then download what you chose (`download_prepare`) and generate in your own tools. When the user makes the picture
themselves, give them the files and a prompt that says what to take from each.

## 6. Save the chosen result back

When you and the user have picked a result, upload it and save it with `reference_save`,
with its scene, so the next agent can continue from it. Save the chosen result, not every
attempt. A result is secondary context, unless the user says otherwise or it is the first clear picture of a new character.

## Projects

A project is one job of the user's, such as a campaign or a lookbook: a board on their library page with the files of that job. The tools take
its name, not an id. A file can be in several, and what defines a character often lies in none.

- **To see what is in one**, give `library_search` its whole name as `project`, not in `query`. The answer then also has the `url` of its board, for the
  user to open. For a new picture go on with `reference_retrieve`.
- **To put files into one**, name it under `projects` at each new file in `reference_save`. Files that are saved already go in and out with
  `project_update`, which also gives a project another name. From then on only the new one finds it.
- **The user names projects, not you.** When none has that name nothing is changed, and you get the names there are. If only one of them can be meant,
  such as after a typo, take that one and tell the user. If several can, ask. For a job that has no project yet, make one with `project_update` and
  `create: true`, and tell the user.
- **Only the user can remove one**, on its board: in the list at the top left, with Remove beside its name. Its files stay in the library. Unless the
  user has said it already, ask before that whether the files should go too. If so, the files come first, with `library_remove`, because afterwards nothing says
  which ones were in it. Tell the user which of them are in another project as well: they go from there too.

## Files the user added on their page

The user can drop files on their library page. Those have no label until you give them one, and stand there under New.

1. Find them: `library_search` with `unlabelled: true`. The same answer lists the characters and scenes there are.
2. First look at one identity file of each character listed there (`library_search` with `role: primary_identity`), so that you recognise them.
3. Then take these files about ten at a time: look at those, label them with `reference_correct`, and only then look at the next. So you describe
   each one while you can still see it, and the user sees them move on their board from the first minutes on. When files of one shoot turn up in different
   rounds, add the scene to the earlier ones then. Search again until nothing is left.
4. Ask everything that is still open in one message at the end, such as who somebody is. Until then say what can be seen of them in the description.

## Fixing a mistake

A wrong description, file name, tag, character, role, origin or scene is fixed with
`reference_correct`, up to 20 files in one call. Do not upload again: the file and its id stay the same. It is a patch,
so only what you name changes, and a file without a change is refused. Send `expectedVersion` exactly as your last read returned it.
`changed_meanwhile` means that somebody changed files after you read them: those are left as they are and stand in `notCorrected` with what they say
now, together with any file that was to take the main mark from one of them. The others are saved. Send only what is still missing of those, with the version from there and a new `mutationKey`.

## Removing

`library_remove` asks, and the user decides on a page of the library. Call it as soon as the user wants
a file, a character or a scene gone, without asking in the chat first. It is never the way to fix a label or a name, to take a file out of a project
(`project_update`), or to remove a project ([Projects](#projects)).

1. Put everything into one call, each item with the `expectedVersion` of your last read: up to 50 files,
   20 characters and 20 scenes. If one is unknown or stale nothing is asked, and `issues` says which.
   With more than 50 files, delete the files first, in calls of their own, and the characters and scenes once those are gone.
2. `files_remain` means that a character or scene has files that are not in the call. Ask the user which of
   them should go, add those, and set `keepFiles: true` when some stay:
   they lose only the character or scene.
3. `needs_approval` has a link that works for 24 hours. Give it to the user. Never open it or press
   for them, even if they ask you to.
4. Send the same call again, with the same `mutationKey`, to learn the answer: the same link while they have
   not decided, a new one when it ran out, `removed`, or `declined`. After a no, ask again only when the user
   wants it after all, with a new `mutationKey`.

A kept file is still found by a removed name that is in its description, tags or file name. Change those
with `reference_correct` when the name should go too.

## Taking the whole library out

`library_export` gives a copy of everything, when the user asks for it. Model Me cannot load an
export back yet: tell the user before anything is deleted because there is a copy. To use a few files, call `download_prepare` instead. The export says how
many files and bytes there are and gives a `curl` command for each part, a plain tar file of about 250 MB. Run them one after the other in the folder where
the library should go and unpack each with `tar -xf`: together they make one folder,
`model-me-library`, with `library.json` (characters, scenes, projects, descriptions, tags) and the files. A file
is named like one from `download_prepare`; `library.json` gives its own name and its SHA-256, to check the copy
with. `sizeBytes` counts the files, so a tar file is a little larger.

Each address gives its part once and has to be used within ten minutes; the transfer itself may
take longer. Instead of running a command, the user can open the address in a browser. When a
command fails, or an address ran out, call again: if `fileCount` and `sizeBytes` are the same as
before, fetch only the parts you lack; if not, the library has changed, so fetch all of them.

## Changing a name

`library_rename` puts the name of a character or a scene right, and adds or takes off a
character's aliases. The old name stays as an alias, so that the next agent that is asked for it
still finds the character. Send `dropOldName: true` only when the old name should go, for example
because it was wrong or private. Even then files keep their descriptions and file names, and the
character its other aliases, such as a short form of the old name: the answer lists the aliases, and
`library_search` with the old name finds the files to change with `reference_correct`. If a new word already belongs to another character you are asked back: ask
the user.

## Retrying

When an error says `retryable: true`, wait as many seconds as `retryAfterSeconds` says, or a moment when it is
not there, and try again; it is safe.
Every write takes a `mutationKey` you make up (16 to 128 characters). Repeat the same key
to retry the same call safely; use a new key for a new intention. `already_done` means that the
call was carried out before and its answer is no longer kept, because something in it was removed
or replaced since: read the library again.
