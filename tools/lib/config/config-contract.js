'use strict';
// Schemas are validation code, not environment settings.
module.exports={
  "team": {
    "type": "object",
    "required": [
      "schemaVersion",
      "team"
    ],
    "properties": {
      "schemaVersion": {
        "type": "integer",
        "enum": [
          2
        ]
      },
      "mcpNames": {
        "type": "object",
        "additionalProperties": {
          "type": "string",
          "minLength": 1
        }
      },
      "taskStores": {
        "type": "array",
        "items": {
          "type": "object",
          "required": [
            "id"
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1
            },
            "enabled": {
              "type": "boolean"
            },
            "adapter": {
              "type": "string",
              "minLength": 1
            },
            "mcpServer": {
              "type": "string",
              "minLength": 1
            },
            "baseUrl": {
              "type": "string",
              "minLength": 1
            }
          },
          "additionalProperties": true
        }
      },
      "codeStores": {
        "type": "array",
        "items": {
          "type": "object",
          "required": [
            "id"
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1
            },
            "enabled": {
              "type": "boolean"
            },
            "adapter": {
              "type": "string",
              "minLength": 1
            },
            "mcpServer": {
              "type": "string",
              "minLength": 1
            },
            "baseUrl": {
              "type": "string",
              "minLength": 1
            }
          },
          "additionalProperties": true
        }
      },
      "defaults": {
        "type": "object",
        "properties": {
          "taskStore": {
            "type": "string",
            "minLength": 1
          },
          "codeStore": {
            "type": "string",
            "minLength": 1
          },
          "project": {
            "type": "string",
            "minLength": 1
          },
          "repository": {
            "type": "string",
            "minLength": 1
          }
        },
        "additionalProperties": false
      },
      "team": {
        "type": "object",
        "required": [
          "id",
          "name",
          "owners"
        ],
        "properties": {
          "id": {
            "type": "string",
            "minLength": 1
          },
          "name": {
            "type": "string",
            "minLength": 1
          },
          "owners": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1
            }
          }
        },
        "additionalProperties": false
      }
    },
    "additionalProperties": false
  },
  "my": {
    "type": "object",
    "required": [
      "schemaVersion",
      "teamId",
      "profile",
      "storage"
    ],
    "properties": {
      "schemaVersion": {
        "type": "integer",
        "enum": [
          2
        ]
      },
      "mcpNames": {
        "type": "object",
        "additionalProperties": {
          "type": "string",
          "minLength": 1
        }
      },
      "taskStores": {
        "type": "array",
        "items": {
          "type": "object",
          "required": [
            "id"
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1
            },
            "enabled": {
              "type": "boolean"
            },
            "adapter": {
              "type": "string",
              "minLength": 1
            },
            "mcpServer": {
              "type": "string",
              "minLength": 1
            },
            "baseUrl": {
              "type": "string",
              "minLength": 1
            }
          },
          "additionalProperties": true
        }
      },
      "codeStores": {
        "type": "array",
        "items": {
          "type": "object",
          "required": [
            "id"
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1
            },
            "enabled": {
              "type": "boolean"
            },
            "adapter": {
              "type": "string",
              "minLength": 1
            },
            "mcpServer": {
              "type": "string",
              "minLength": 1
            },
            "baseUrl": {
              "type": "string",
              "minLength": 1
            }
          },
          "additionalProperties": true
        }
      },
      "defaults": {
        "type": "object",
        "properties": {
          "taskStore": {
            "type": "string",
            "minLength": 1
          },
          "codeStore": {
            "type": "string",
            "minLength": 1
          },
          "project": {
            "type": "string",
            "minLength": 1
          },
          "repository": {
            "type": "string",
            "minLength": 1
          }
        },
        "additionalProperties": false
      },
      "teamId": {
        "anyOf": [
          {
            "type": "string",
            "minLength": 1
          },
          {
            "type": "null"
          }
        ]
      },
      "preferences": {
        "type": "object",
        "properties": {
          "addressAs": {
            "anyOf": [
              { "type": "string", "minLength": 1 },
              { "type": "null" }
            ]
          },
          "addressMode": {
            "type": "string",
            "enum": ["formal", "informal"]
          },
          "responseDetail": {
            "type": "string",
            "enum": ["auto", "brief", "detailed"]
          }
        },
        "additionalProperties": true
      },
      "profile": {
        "type": "object",
        "required": [
          "name",
          "email"
        ],
        "properties": {
          "name": {
            "type": "string",
            "minLength": 1
          },
          "email": {
            "type": "string",
            "minLength": 1
          }
        },
        "additionalProperties": false
      },
      "storage": {
        "type": "object",
        "required": [
          "mode"
        ],
        "properties": {
          "mode": {
            "type": "string",
            "enum": [
              "local",
              "repository"
            ]
          },
          "repositoryUrl": {
            "type": "string",
            "minLength": 1
          }
        },
        "additionalProperties": false
      }
    },
    "additionalProperties": false
  },
  "master": {
    "type": "object",
    "required": [
      "schemaVersion",
      "defaults",
      "execution"
    ],
    "properties": {
      "schemaVersion": {
        "type": "integer",
        "enum": [
          2
        ]
      },
      "defaults": {
        "type": "object",
        "additionalProperties": false
      },
      "execution": {
        "type": "object",
        "required": [
          "maxProcessDepth"
        ],
        "properties": {
          "maxProcessDepth": {
            "type": "integer",
            "minimum": 1
          }
        },
        "additionalProperties": false
      },
      "feedback": {
        "type": "object",
        "required": [
          "mailRecipients"
        ],
        "properties": {
          // Адрес как строка проверяет только форма языка контракта; правильность адреса и предел
          // в 8 получателей считает получатель списка (rk-send-feedback), ему и видеть форму.
          "mailRecipients": {
            "type": "array",
            "minItems": 1,
            "items": {
              "type": "string",
              "minLength": 3
            }
          }
        },
        "additionalProperties": false
      },
      "mcpServersAlias": {
        "type": "object",
        "additionalProperties": {
          "type": "object",
          "required": [
            "displayName",
            "description"
          ],
          "properties": {
            "displayName": {
              "type": "string",
              "minLength": 1
            },
            "description": {
              "type": "string",
              "minLength": 1
            },
            "defaultServer": {
              "anyOf": [
                { "type": "string", "minLength": 1 },
                { "type": "null" }
              ]
            }
          },
          "additionalProperties": false
        }
      }
    },
    "additionalProperties": false
  }
};
