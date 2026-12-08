export const requiredBindings = {
    "database": [
        "databaseState",
        "ensureDatabaseCredentials",
        "reconcileDatabaseLocked",
        "recoverFailedEmptyLocked"
    ],
    "templates": [
        "buildTemplate",
        "collectTemplates",
        "environmentReferences",
        "readTemplates",
        "withDatabasePreparation",
        "withTemplateCopy"
    ],
    "edge": [
        "edgeReady",
        "startEdge",
        "stopEdge",
        "tailnetNodeName",
        "writeServeConfiguration"
    ],
    "plans": [
        "assertPlansRestorable",
        "movePlansToWorktree",
        "planEntries",
        "readPlanPointer",
        "restorePlansFromWorktree"
    ],
    "phpactor": [
        "preparePhpactorConfig"
    ],
    "agent_runtime": [
        "linkSharedAgentTools"
    ],
    "index_control": [
        "joinCancelledIndex",
        "processIdentity",
        "sameProcess",
        "stopIndexProcesses",
        "withIndexPriority",
        "stopAgentTools",
        "deleteIndex",
        "queueIndexBuild",
        "buildIndex"
    ],
    "teardown_runtime": [
        "privateWorkers",
        "stopPrivateWorkers"
    ]
};
