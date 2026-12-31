// SPDX-License-Identifier: AGPL-3.0-only
//! The compiled-in tool surface: the verbs, declared as data (no count: it drifted).
//!
//! **This file is the list, and it is the ONLY file a guard reads to answer
//! "what can an MCP connection do?"** `scripts/check-mcp-tool-surface.mjs` parses
//! the declarations below rather than a document about them, so the answer cannot
//! be a second opinion: a tool that exists here exists, and a capability named in
//! a description here is a capability the surface offers.
//!
//! **The list is a constant expression, and that is a security property.** Tool
//! descriptions are what a model decides to trust, so a description that a note
//! could contribute text to is an injection path into every later call. Nothing
//! here reads the vault, the filesystem, the environment or the client's frame;
//! the string literals below are the whole input, and the guard fails on any
//! `format!`, `concat!`, `include_str!` or `env!` in this file so the property is
//! checked rather than assumed.
//!
//! **Every tool is an injection surface and a scope-enforcement site.** The
//! surface widened in myne-md/myne#56 along lines that keep the one rule that
//! decides what a verb may name: **a verb may read or write a vault object by
//! id, and no verb may name a path or a URL.** A by-id verb stays inside the
//! vault the grant covers; a path argument would let a caller name a file outside
//! it, and a URL argument would make this process the retrieval leg of the
//! trifecta. Delete stays absent by decision. Rename stays absent for notes
//! (a retitle rewrites the notes that link to the target, and those notes are
//! outside any grant) and is present for attachments, whose filenames are
//! display labels on a content-addressed id. Whole-body replace is absent except
//! `note_history_restore`, whose body comes from the user's own snapshot store
//! under the same scope gate and a restore point. Lifecycle transitions are
//! explicit verbs rather than hidden field writes, and every non-live state a
//! caller can reach is a state the grant names in `visible_states`.
//!
//! **No tool reaches outside the vault.** No fetch, no mail, no shell, no
//! clipboard, no URL dereference, no path argument. The moment one does, Myne
//! assembles all three legs of the lethal trifecta itself and becomes the
//! exfiltration path rather than the data source. Two witnesses hold that:
//! `tools_test.rs` scans the compiled list for the vocabulary, and
//! `scripts/check-mcp-tool-surface.mjs` does the same from outside the build so a
//! `cargo test` nobody ran cannot be the only gate.
//!
//! Scope is named in the descriptions because the caller must be able to tell a
//! refusal from a bug, but *enforcement* lives host-side
//! (`core/src/plugins/mcp/`). The words "granted read scope" and "write grant"
//! here are a promise about what the host will check, not a check this process
//! performs.

use serde_json::{json, Value};

/// The tool list, as the wire wants it: name, title, description, annotations,
/// input schema, and the output schema every verb declares.
pub fn catalog() -> Vec<Value> {
    vec![
        json!({
            "name": "note_search",
            "title": "Search notes",
            "description": "Search the notes inside the folders this connection may read. Returns each match with its note id, its title, its folder as the note spells it and as a canonical key, its updated stamp, tags and typed properties, plus a short excerpt that contains a matched term, never the whole note. Filters narrow the match set: tag, property, task, backlink_of and heading are answered from the index without evaluating saved views. A query is matched as written first; a spelling differing only in Turkish diacritics is tried only when that first reading finds nothing. state selects live (default) or a non-live state the grant names in visible_states. A folder argument names ONE folder unless recursive is true; a folder outside the granted read scope is refused, a folder that does not exist answers an empty page. At most 50 matches per call; nextCursor continues the same query. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Text to look for in note titles and bodies. Matched as written first; diacritics-folded only when that finds nothing."
                    },
                    "folder": {
                        "type": "string",
                        "description": "Restrict to this folder path; subfolders only when recursive is true. Must be inside the granted read scope."
                    },
                    "recursive": {
                        "type": "boolean",
                        "description": "Include notes in subfolders of folder as well as the folder itself. Default false: a folder names exactly ONE folder."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return, 1 to 50. A larger value is clamped to the maximum.",
                        "minimum": 1,
                        "maximum": 50
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque nextCursor from the previous call with the SAME arguments. Changing any argument (or the sort) invalidates the cursor."
                    },
                    "state": {
                        "type": "string",
                        "enum": [
                            "live",
                            "trash",
                            "archive",
                            "template",
                            "conflict"
                        ],
                        "description": "Which working-set state to address: live (default) or a non-live state the connection's grant lists in visible_states. A state the grant does not list is refused, not answered empty. Tombstoned notes are never addressable."
                    },
                    "tag": {
                        "type": "string",
                        "description": "Include only notes carrying this tag (display or folded spelling)."
                    },
                    "property": {
                        "type": "object",
                        "description": "Include only notes whose typed frontmatter property key matches op against value. op defaults to eq.",
                        "properties": {
                            "key": {
                                "type": "string",
                                "description": "The frontmatter property name."
                            },
                            "op": {
                                "type": "string",
                                "enum": [
                                    "eq",
                                    "ne",
                                    "contains",
                                    "gt",
                                    "lt",
                                    "gte",
                                    "lte",
                                    "exists"
                                ],
                                "description": "Comparison applied to the note's typed property. Default eq."
                            },
                            "value": {
                                "type": "string",
                                "description": "Value to compare against; omitted for exists."
                            }
                        },
                        "required": [
                            "key"
                        ]
                    },
                    "task": {
                        "type": "string",
                        "enum": [
                            "any",
                            "open",
                            "done"
                        ],
                        "description": "Include only notes that have a task line: any, open, or done."
                    },
                    "backlink_of": {
                        "type": "string",
                        "description": "A note id (any letter case); include only notes whose outbound wikilinks point at that note."
                    },
                    "heading": {
                        "type": "string",
                        "description": "Include only notes that contain a heading matching this text (case-insensitive substring)."
                    }
                },
                "required": [
                    "query"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "noteId": {
                                    "type": "string"
                                },
                                "title": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "folder": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "folderKey": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "excerpt": {
                                    "type": "string"
                                },
                                "updated": {
                                    "type": [
                                        "integer",
                                        "null"
                                    ]
                                },
                                "tags": {
                                    "type": "array",
                                    "items": {
                                        "type": "string"
                                    }
                                },
                                "properties": {
                                    "type": "array",
                                    "items": {
                                        "type": "object"
                                    }
                                }
                            }
                        }
                    },
                    "truncated": {
                        "type": "boolean"
                    },
                    "totalCount": {
                        "type": "integer"
                    },
                    "nextCursor": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "note_read",
            "title": "Read a note",
            "description": "Read one note in full: its frontmatter and markdown body, exactly as stored. The id is accepted in any letter case; a value that is not a UUIDv7 is refused as an invalid id rather than as a missing note. state selects live (default) or a non-live state the grant names in visible_states. A note outside the folders this connection may read, or in a state it may not see, is refused rather than returned. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note id to read, any letter case."
                    },
                    "state": {
                        "type": "string",
                        "enum": [
                            "live",
                            "trash",
                            "archive",
                            "template",
                            "conflict"
                        ],
                        "description": "Which working-set state to address: live (default) or a non-live state the connection's grant lists in visible_states. A state the grant does not list is refused, not answered empty. Tombstoned notes are never addressable."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "body": {
                        "type": "string"
                    }
                }
            }
        }),
        json!({
            "name": "note_read_many",
            "title": "Read several notes",
            "description": "Read up to 50 notes in one call. Ids are canonicalised per item: one invalid or out-of-scope id becomes one entry in errors and does not discard the rest. The batch is bounded by the response-size cap; when it is cut, truncated is true and nextIds lists the ids left unanswered, in request order, so the caller can ask for them next. state selects live (default) or a non-live state the grant names in visible_states. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_ids": {
                        "type": "array",
                        "items": {
                            "type": "string"
                        },
                        "description": "Between 1 and 50 note ids."
                    },
                    "state": {
                        "type": "string",
                        "enum": [
                            "live",
                            "trash",
                            "archive",
                            "template",
                            "conflict"
                        ],
                        "description": "Which working-set state to address: live (default) or a non-live state the connection's grant lists in visible_states. A state the grant does not list is refused, not answered empty. Tombstoned notes are never addressable."
                    }
                },
                "required": [
                    "note_ids"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "noteId": {
                                    "type": "string"
                                },
                                "body": {
                                    "type": "string"
                                }
                            }
                        }
                    },
                    "errors": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "noteId": {
                                    "type": "string"
                                },
                                "reason": {
                                    "type": "string"
                                }
                            }
                        }
                    },
                    "truncated": {
                        "type": "boolean"
                    },
                    "nextIds": {
                        "type": "array",
                        "items": {
                            "type": "string"
                        }
                    }
                }
            }
        }),
        json!({
            "name": "note_list",
            "title": "List notes",
            "description": "List the notes inside the folders this connection may read, one page per call, with note id, title, folder, folderKey, updated stamp, tags and typed properties. Filters by tag, property, task, backlink_of and heading are answered from the index. state selects live (default) or a non-live state the grant names in visible_states. sort orders by note_id (default), title, updated or folder, ascending (default) or descending; nextCursor continues the same query and sort. A folder outside the granted read scope is refused; a folder that does not exist answers an empty page. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": {
                        "type": "string",
                        "description": "Restrict to this folder path; subfolders only when recursive is true. Must be inside the granted read scope."
                    },
                    "recursive": {
                        "type": "boolean",
                        "description": "Include notes in subfolders of folder as well as the folder itself. Default false: a folder names exactly ONE folder."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return, 1 to 500. A larger value is clamped to the maximum.",
                        "minimum": 1,
                        "maximum": 500
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque nextCursor from the previous call with the SAME arguments. Changing any argument (or the sort) invalidates the cursor."
                    },
                    "state": {
                        "type": "string",
                        "enum": [
                            "live",
                            "trash",
                            "archive",
                            "template",
                            "conflict"
                        ],
                        "description": "Which working-set state to address: live (default) or a non-live state the connection's grant lists in visible_states. A state the grant does not list is refused, not answered empty. Tombstoned notes are never addressable."
                    },
                    "tag": {
                        "type": "string",
                        "description": "Include only notes carrying this tag."
                    },
                    "property": {
                        "type": "object",
                        "description": "Include only notes whose typed frontmatter property key matches op against value. op defaults to eq.",
                        "properties": {
                            "key": {
                                "type": "string",
                                "description": "The frontmatter property name."
                            },
                            "op": {
                                "type": "string",
                                "enum": [
                                    "eq",
                                    "ne",
                                    "contains",
                                    "gt",
                                    "lt",
                                    "gte",
                                    "lte",
                                    "exists"
                                ],
                                "description": "Comparison applied to the note's typed property. Default eq."
                            },
                            "value": {
                                "type": "string",
                                "description": "Value to compare against; omitted for exists."
                            }
                        },
                        "required": [
                            "key"
                        ]
                    },
                    "task": {
                        "type": "string",
                        "enum": [
                            "any",
                            "open",
                            "done"
                        ],
                        "description": "Include only notes that have a task line: any, open, or done."
                    },
                    "backlink_of": {
                        "type": "string",
                        "description": "A note id (any letter case); include only notes whose outbound wikilinks point at that note."
                    },
                    "heading": {
                        "type": "string",
                        "description": "Include only notes that contain a heading matching this text (case-insensitive substring)."
                    },
                    "sort": {
                        "type": "string",
                        "enum": [
                            "note_id",
                            "title",
                            "updated",
                            "folder"
                        ],
                        "description": "Sort key. Default note_id."
                    },
                    "order": {
                        "type": "string",
                        "enum": [
                            "asc",
                            "desc"
                        ],
                        "description": "Sort direction. Default asc."
                    }
                }
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "noteId": {
                                    "type": "string"
                                },
                                "title": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "folder": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "folderKey": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "updated": {
                                    "type": [
                                        "integer",
                                        "null"
                                    ]
                                },
                                "tags": {
                                    "type": "array",
                                    "items": {
                                        "type": "string"
                                    }
                                },
                                "properties": {
                                    "type": "array",
                                    "items": {
                                        "type": "object"
                                    }
                                }
                            }
                        }
                    },
                    "truncated": {
                        "type": "boolean"
                    },
                    "totalCount": {
                        "type": "integer"
                    },
                    "nextCursor": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "vault_list",
            "title": "List vault folders",
            "description": "List the folders this connection may read with how many notes each holds right now, including empty folders that exist in the vault as count 0. The root folder is reported with folder null. Answers the same folder set vault_state counts, so folder_count in vault_state and the rows here agree. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {}
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "folder": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "count": {
                                    "type": "integer"
                                }
                            }
                        }
                    }
                }
            }
        }),
        json!({
            "name": "vault_state",
            "title": "Vault state",
            "description": "Report what this connection may do right now: whether the vault is unlocked, whether external access is on, the read scope (folder count, note count), the write scope (read-only, folders writable, whether writing follows read), the verbs switched off for this connection, the note states the grant opens, and the app version. Also reports how many excluded folders the connection can read because a sibling exclusion left them open. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {}
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "unlocked": {
                        "type": "boolean"
                    },
                    "externalAccess": {
                        "type": "boolean"
                    },
                    "granted": {
                        "type": "boolean"
                    },
                    "readOnly": {
                        "type": "boolean"
                    },
                    "folderCount": {
                        "type": "integer"
                    },
                    "noteCount": {
                        "type": "integer"
                    },
                    "readableFolderCount": {
                        "type": "integer"
                    },
                    "writeFolderCount": {
                        "type": "integer"
                    },
                    "writeFollowsRead": {
                        "type": "boolean"
                    },
                    "writeFolders": {
                        "type": "array",
                        "items": {
                            "type": "string"
                        }
                    },
                    "disabledVerbs": {
                        "type": "array",
                        "items": {
                            "type": "string"
                        }
                    },
                    "visibleStates": {
                        "type": "array",
                        "items": {
                            "type": "string"
                        }
                    },
                    "excludedFolderCount": {
                        "type": "integer"
                    },
                    "staleExclusionCount": {
                        "type": "integer"
                    },
                    "appVersion": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "note_create",
            "title": "Create a note",
            "description": "Create a new note with a title and markdown body inside a folder the connection may write. The note is created live with the ordinary frontmatter. Optionally send an idempotency_key: a repeat of the same key for this connection within about ten minutes returns the first call's answer instead of creating a second note. A folder inside the read scope but outside the write grant does not create anything. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": {
                        "type": "string",
                        "description": "Folder to create the note in. Must be inside the write grant; empty string is the vault root."
                    },
                    "title": {
                        "type": "string",
                        "description": "The note's title, written into its frontmatter."
                    },
                    "body": {
                        "type": "string",
                        "description": "The note's markdown body."
                    },
                    "idempotency_key": {
                        "type": "string",
                        "description": "Optional retry key, up to 200 characters: a second call with the same key returns the first answer instead of creating another note. Remembered for about ten minutes in app memory."
                    }
                },
                "required": [
                    "folder",
                    "title",
                    "body"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    }
                }
            }
        }),
        json!({
            "name": "note_append",
            "title": "Append to a note",
            "description": "Append markdown to the END of an existing note, leaving every byte already in it untouched. The markdown is refused if it would add frontmatter after the first block; it is appended after the body instead. Optionally send an idempotency_key: a repeat of the same key for this connection within about ten minutes returns the first call's answer instead of appending twice. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to append to, any letter case."
                    },
                    "markdown": {
                        "type": "string",
                        "description": "Markdown to add at the end of the note."
                    },
                    "idempotency_key": {
                        "type": "string",
                        "description": "Optional retry key, up to 200 characters: a second call with the same key returns the first answer instead of appending twice. Remembered for about ten minutes in app memory."
                    }
                },
                "required": [
                    "note_id",
                    "markdown"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    }
                }
            }
        }),
        json!({
            "name": "note_set_field",
            "title": "Set or clear a frontmatter field",
            "description": "Set one top-level frontmatter field on a note to a typed value (string, number, boolean or a flat list of those) or remove it with clear: true, authorised by a saved view the user approved. The view must declare the field writable. The reserved working-set markers (trashed, deleted, archived, template, conflict) and folder are refused: use the dedicated transition verbs and note_move for those. expected_value guards a concurrent change: omit it to mean the field is absent, and a mismatch is refused as note_changed rather than overwritten. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note whose field changes."
                    },
                    "view_id": {
                        "type": "string",
                        "description": "The approved saved view whose declaration authorises this write, as view_list reports it."
                    },
                    "field": {
                        "type": "string",
                        "description": "The frontmatter field name; a plain key."
                    },
                    "value": {
                        "description": "The JSON value to write: a string, number, boolean or a flat list of those. Omit when clear is true.",
                        "anyOf": [
                            {
                                "type": "string"
                            },
                            {
                                "type": "number"
                            },
                            {
                                "type": "boolean"
                            },
                            {
                                "type": "array",
                                "items": {
                                    "anyOf": [
                                        {
                                            "type": "string"
                                        },
                                        {
                                            "type": "number"
                                        },
                                        {
                                            "type": "boolean"
                                        }
                                    ]
                                }
                            }
                        ]
                    },
                    "clear": {
                        "type": "boolean",
                        "description": "Remove the field from the frontmatter instead of setting it. Default false."
                    },
                    "expected_value": {
                        "type": "string",
                        "description": "Optional guard: the value the caller believes is on disk. Omit to mean the field is absent. A mismatch is refused as note_changed."
                    }
                },
                "required": [
                    "note_id",
                    "view_id",
                    "field"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "field": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    }
                }
            }
        }),
        json!({
            "name": "note_move",
            "title": "Move a note",
            "description": "Move one note to another folder inside the granted read and write scopes, rewriting its folder field and leaving its body untouched. Both the folder it leaves and the folder it lands in are checked; a move to the folder it is already in is refused as move_to_same_folder. The note's title is never changed by a move. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to move, any letter case."
                    },
                    "folder": {
                        "type": "string",
                        "description": "Destination folder path. Must be inside both the read scope and the write grant; empty string is the vault root."
                    }
                },
                "required": [
                    "note_id",
                    "folder"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    }
                }
            }
        }),
        json!({
            "name": "note_edit",
            "title": "Edit a note at one anchor",
            "description": "Replace a passage of a note located by the exact text it currently contains, exactly once: an anchor that appears zero times (anchor_not_found) or more than once (anchor_not_unique) is refused rather than placed, which is what makes this an anchored edit and not a body replace. The replacement may not move the note out of its folder (edit_would_move), may not add a working-set marker such as trashed, archived or template (edit_would_hide), and may not change the title (edit_would_retitle): retitling stays an action in Myne, because titles key wikilinks in other notes. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to edit, any letter case."
                    },
                    "source": {
                        "type": "string",
                        "description": "The exact text to replace, which must occur exactly once in the note. A missing or non-unique anchor is refused."
                    },
                    "replacement": {
                        "type": "string",
                        "description": "The text that takes the anchor's place."
                    }
                },
                "required": [
                    "note_id",
                    "source",
                    "replacement"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    }
                }
            }
        }),
        json!({
            "name": "attachment_list",
            "title": "List attachments",
            "description": "List the files whose folder this connection may read, with attachment id, display filename, folder, content type, size and creation stamp. A file's scope is the folder it is filed in, not the folders of notes that embed it. folder names one folder unless recursive is true; name_contains filters case-insensitively. Paged with nextCursor. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": {
                        "type": "string",
                        "description": "Restrict to this folder path; subfolders only when recursive is true. Must be inside the granted read scope."
                    },
                    "recursive": {
                        "type": "boolean",
                        "description": "Include notes in subfolders of folder as well as the folder itself. Default false: a folder names exactly ONE folder."
                    },
                    "name_contains": {
                        "type": "string",
                        "description": "Only files whose display filename contains this text, case-insensitive."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return, 1 to 500. A larger value is clamped to the maximum.",
                        "minimum": 1,
                        "maximum": 500
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque nextCursor from the previous call with the SAME arguments. Changing any argument (or the sort) invalidates the cursor."
                    }
                }
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "attachmentId": {
                                    "type": "string"
                                },
                                "filename": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "folder": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "contentType": {
                                    "type": "string"
                                },
                                "size": {
                                    "type": "integer"
                                },
                                "createdAt": {
                                    "type": "integer"
                                }
                            }
                        }
                    },
                    "truncated": {
                        "type": "boolean"
                    },
                    "totalCount": {
                        "type": "integer"
                    },
                    "nextCursor": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "attachment_embeds",
            "title": "Notes embedding an attachment",
            "description": "List the live, in-scope notes that embed one attachment, with note id, title, folder and folderKey. The attachment is resolved through the catalog first, so an unknown or out-of-scope id is refused rather than answered empty. Notes outside the read scope or outside the live state are omitted. Paged with nextCursor. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "attachment_id": {
                        "type": "string",
                        "description": "The attachment whose embedding notes are wanted."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return, 1 to 50. A larger value is clamped to the maximum.",
                        "minimum": 1,
                        "maximum": 50
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque nextCursor from the previous call with the SAME arguments. Changing any argument (or the sort) invalidates the cursor."
                    }
                },
                "required": [
                    "attachment_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "noteId": {
                                    "type": "string"
                                },
                                "title": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "folder": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                },
                                "folderKey": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                }
                            }
                        }
                    },
                    "truncated": {
                        "type": "boolean"
                    },
                    "totalCount": {
                        "type": "integer"
                    },
                    "nextCursor": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "attachment_read",
            "title": "Read an attachment's text",
            "description": "Return the text extracted from one attachment, or null when nothing was ever extracted from it (a video, an unsupported type) — distinct from an empty file. The clamp runs before the file is decrypted: an attachment outside the granted read scope is refused without being opened. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "attachment_id": {
                        "type": "string",
                        "description": "The attachment id to read."
                    }
                },
                "required": [
                    "attachment_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "text": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "calendar_read",
            "title": "Read calendar events",
            "description": "Read the calendar events derived from note frontmatter between two days, inclusive. The window is bounded to 366 days and a wider window is refused. Rows are clamped to the granted read scope, so an event in an unreadable folder is omitted. Paged with nextCursor; limit is clamped to the list range. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "from": {
                        "type": "string",
                        "description": "First day of the window, inclusive, as an ISO date (YYYY-MM-DD) or an instant."
                    },
                    "to": {
                        "type": "string",
                        "description": "Last day of the window, inclusive."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return, 1 to 500. A larger value is clamped to the maximum.",
                        "minimum": 1,
                        "maximum": 500
                    },
                    "zone": {
                        "type": "string",
                        "description": "Time zone name for the window; omit for UTC."
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque nextCursor from the previous call with the SAME arguments. Changing any argument (or the sort) invalidates the cursor."
                    }
                },
                "required": [
                    "from",
                    "to"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "noteId": {
                                    "type": "string"
                                },
                                "date": {
                                    "type": "string"
                                },
                                "title": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                }
                            }
                        }
                    },
                    "truncated": {
                        "type": "boolean"
                    },
                    "totalCount": {
                        "type": "integer"
                    },
                    "nextCursor": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "view_list",
            "title": "List saved views",
            "description": "List the vault's saved views with id, name, type, whether this device approved the view's current definition, and the frontmatter fields the view declares writable. Evaluation of a view stays in Myne's own view engine: this verb lists so a client can answer which view authorises a field write, and no server-side view evaluator exists. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {}
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "viewId": {
                                    "type": "string"
                                },
                                "name": {
                                    "type": "string"
                                },
                                "viewType": {
                                    "type": "string"
                                },
                                "approved": {
                                    "type": "boolean"
                                },
                                "writeFields": {
                                    "type": "array",
                                    "items": {
                                        "type": "string"
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }),
        json!({
            "name": "note_trash",
            "title": "Trash a note",
            "description": "Move one note to the trash by writing its trashed stamp, clearing any archive stamp, so it leaves the live, archive and template lists. Nothing is deleted: note_restore returns it. Trashing a note already in the trash is a no-op that answers trash. The note must be visible to this connection: live notes are always addressable and a trashed note needs trash in the grant's visible_states. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to transition, any letter case."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    },
                    "state": {
                        "type": "string",
                        "description": "The note's state after the write (or the state it was already in)."
                    }
                }
            }
        }),
        json!({
            "name": "note_restore",
            "title": "Restore a trashed note",
            "description": "Clear the trashed stamp on one note so it returns to the live list; a note that is not trashed is left as it is. The note must be visible to this connection, which means trash in the grant's visible_states for a trashed note. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to transition, any letter case."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    },
                    "state": {
                        "type": "string",
                        "description": "The note's state after the write (or the state it was already in)."
                    }
                }
            }
        }),
        json!({
            "name": "note_archive",
            "title": "Archive a note",
            "description": "Archive one note by writing its archived stamp, clearing any trash stamp, so it leaves the live, trash and template lists. Archiving a note already archived is a no-op. The note must be visible to this connection; an archived note needs archive in the grant's visible_states. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to transition, any letter case."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    },
                    "state": {
                        "type": "string",
                        "description": "The note's state after the write (or the state it was already in)."
                    }
                }
            }
        }),
        json!({
            "name": "note_unarchive",
            "title": "Unarchive a note",
            "description": "Clear the archived stamp on one note so it returns to the live list; a note that is not archived is left as it is. An archived note needs archive in the grant's visible_states to be addressed. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to transition, any letter case."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    },
                    "state": {
                        "type": "string",
                        "description": "The note's state after the write (or the state it was already in)."
                    }
                }
            }
        }),
        json!({
            "name": "note_template",
            "title": "Mark a note as template",
            "description": "Mark one note as a template by writing template: true, so it leaves the live list and appears when template state is visible. A note already a template is a no-op. A template needs template in the grant's visible_states to be addressed once marked. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to transition, any letter case."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    },
                    "state": {
                        "type": "string",
                        "description": "The note's state after the write (or the state it was already in)."
                    }
                }
            }
        }),
        json!({
            "name": "note_untemplate",
            "title": "Remove a note's template mark",
            "description": "Remove the template mark from one note so it returns to the live list; a note that is not a template is left as it is. A template needs template in the grant's visible_states to be addressed. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to transition, any letter case."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    },
                    "state": {
                        "type": "string",
                        "description": "The note's state after the write (or the state it was already in)."
                    }
                }
            }
        }),
        json!({
            "name": "note_history",
            "title": "List a note's saved revisions",
            "description": "List one note's saved revisions, newest first, with snapshot id, capture time, sealed size and resolved author when known. History is the note's own snapshot store; the note must be visible to this connection and inside a readable folder. Paged with nextCursor and a limit clamped to the list range. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note whose saved revisions are wanted."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return, 1 to 50. A larger value is clamped to the maximum.",
                        "minimum": 1,
                        "maximum": 50
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque nextCursor from the previous call with the SAME arguments. Changing any argument (or the sort) invalidates the cursor."
                    }
                },
                "required": [
                    "note_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "snapshotId": {
                                    "type": "string"
                                },
                                "capturedAtMs": {
                                    "type": "integer"
                                },
                                "sizeBytes": {
                                    "type": "integer"
                                },
                                "author": {
                                    "type": [
                                        "string",
                                        "null"
                                    ]
                                }
                            }
                        }
                    },
                    "truncated": {
                        "type": "boolean"
                    },
                    "totalCount": {
                        "type": "integer"
                    },
                    "nextCursor": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
        json!({
            "name": "note_history_restore",
            "title": "Restore a saved revision",
            "description": "Write one saved revision back over a note. This is the surface's one explicit whole-body replacement and it is narrower than an edit: the body comes from the note's OWN snapshot store, the snapshot id must be one of this note's revisions, the write is gated by the same read and write scope as every write verb, and a restore point of the current body is kept first so the restore itself can be undone. Refused when the note is open in Myne's editor (note_open_in_editor). A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": {
                        "type": "string",
                        "description": "The note to restore over."
                    },
                    "snapshot_id": {
                        "type": "string",
                        "description": "A snapshot id returned by note_history for this note."
                    }
                },
                "required": [
                    "note_id",
                    "snapshot_id"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "noteId": {
                        "type": "string"
                    },
                    "snapshotId": {
                        "type": "string"
                    },
                    "folder": {
                        "type": "string"
                    }
                }
            }
        }),
        json!({
            "name": "attachment_import",
            "title": "Import an attachment",
            "description": "Import one attachment from inline standard base64 bytes into a folder the connection may write, through the same ingest pipeline Myne's picker uses (type sniffed host-side, content-addressed id, deduplicated). The payload is capped at 8 MiB of raw bytes; base64 of a larger file is refused before it is decoded. A fresh import is filed in folder; a deduplication hit keeps its existing placement and returns that row. There is no delete or trash verb for attachments. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": {
                        "type": "string",
                        "description": "Destination folder path. Must be inside the write grant; empty string is the vault root."
                    },
                    "filename": {
                        "type": "string",
                        "description": "Optional display filename; a non-empty name after trimming. Omit to let Myne name it from the sniffed type."
                    },
                    "content_base64": {
                        "type": "string",
                        "description": "The file bytes as standard base64, at most 8 MiB decoded."
                    }
                },
                "required": [
                    "folder",
                    "content_base64"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "attachmentId": {
                        "type": "string"
                    },
                    "filename": {
                        "type": [
                            "string",
                            "null"
                        ]
                    },
                    "folder": {
                        "type": [
                            "string",
                            "null"
                        ]
                    },
                    "contentType": {
                        "type": "string"
                    },
                    "size": {
                        "type": "integer"
                    },
                    "createdAt": {
                        "type": "integer"
                    }
                }
            }
        }),
        json!({
            "name": "attachment_rename",
            "title": "Rename an attachment",
            "description": "Change one attachment's display filename. The content-addressed id, the blob and the stored placement do not change; duplicates are allowed because the id is the key and the filename is a display label. The attachment must be inside the granted read scope and its folder writable. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "attachment_id": {
                        "type": "string",
                        "description": "The attachment to rename."
                    },
                    "filename": {
                        "type": "string",
                        "description": "The new display filename; non-empty after trimming."
                    }
                },
                "required": [
                    "attachment_id",
                    "filename"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "attachmentId": {
                        "type": "string"
                    },
                    "filename": {
                        "type": [
                            "string",
                            "null"
                        ]
                    },
                    "folder": {
                        "type": [
                            "string",
                            "null"
                        ]
                    },
                    "contentType": {
                        "type": "string"
                    },
                    "size": {
                        "type": "integer"
                    },
                    "createdAt": {
                        "type": "integer"
                    }
                }
            }
        }),
        json!({
            "name": "attachment_move",
            "title": "Move an attachment",
            "description": "File one attachment into another vault folder. Both halves are checked: the folder it leaves must be readable and writable (otherwise the move is queued), and the destination must be readable and writable. Moving a file to the folder it is already in is a no-op that answers its row. A write aimed at a folder this connection may read but not write is not applied: it is queued as a proposal in Myne's review card, and the call answers write_queued_for_review with structuredContent queued:true and the folder. Call again after the user accepts it.",
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "attachment_id": {
                        "type": "string",
                        "description": "The attachment to move."
                    },
                    "folder": {
                        "type": "string",
                        "description": "Destination folder path, inside both the read scope and the write grant; empty string is the vault root."
                    }
                },
                "required": [
                    "attachment_id",
                    "folder"
                ]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "attachmentId": {
                        "type": "string"
                    },
                    "filename": {
                        "type": [
                            "string",
                            "null"
                        ]
                    },
                    "folder": {
                        "type": [
                            "string",
                            "null"
                        ]
                    },
                    "contentType": {
                        "type": "string"
                    },
                    "size": {
                        "type": "integer"
                    },
                    "createdAt": {
                        "type": "integer"
                    }
                }
            }
        }),
        json!({
            "name": "vault_changes",
            "title": "Read recent note changes",
            "description": "Read the note changes recorded since a revision in this unlock session, in revision order, clamped to the granted read scope and to the states the grant opens. The journal lives in app memory: it records note ids, monotonic revisions, a coarse kind (created or updated) and timestamps, never note text, and it clears on lock or restart. A cursor from an earlier session answers resyncRequired true with no items; re-read with note_list and start again without since. Paged with nextCursor. Read-only.",
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "since": {
                        "type": "integer",
                        "description": "A revision number from an earlier answer; omit to read from the journal's start.",
                        "minimum": 0
                    },
                    "epoch": {
                        "type": "string",
                        "description": "The session epoch from that earlier answer."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of items to return, 1 to 50. A larger value is clamped to the maximum.",
                        "minimum": 1,
                        "maximum": 50
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque nextCursor from the previous call with the SAME arguments. Changing any argument (or the sort) invalidates the cursor."
                    }
                }
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "epoch": {
                        "type": "string"
                    },
                    "revision": {
                        "type": "integer"
                    },
                    "resyncRequired": {
                        "type": "boolean"
                    },
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "revision": {
                                    "type": "integer"
                                },
                                "noteId": {
                                    "type": "string"
                                },
                                "kind": {
                                    "type": "string"
                                },
                                "atMs": {
                                    "type": "integer"
                                }
                            }
                        }
                    },
                    "totalCount": {
                        "type": "integer"
                    },
                    "nextCursor": {
                        "type": [
                            "string",
                            "null"
                        ]
                    }
                }
            }
        }),
    ]
}
