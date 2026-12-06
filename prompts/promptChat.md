<!-- promptChat · USER 段外置模板。{{变量}} 由 core/prompt.js 注入；删掉变量会让本条回退内置。 -->
===== USER =====
{{ctx}}

【对话历史】
{{historyText}}

【用户新消息】
{{userText}}