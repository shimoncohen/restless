{{- define "restless.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "restless.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "restless.selectorLabels" -}}
app.kubernetes.io/name: {{ include "restless.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "restless.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "restless.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "restless.cloudProviderFlavor" -}}
{{- if .Values.global.cloudProvider.flavor -}}
{{- .Values.global.cloudProvider.flavor -}}
{{- else -}}
{{- .Values.cloudProvider.flavor | default "minikube" -}}
{{- end -}}
{{- end -}}

{{- define "restless.dockerRegistryUrl" -}}
{{- $url := .Values.global.cloudProvider.dockerRegistryUrl | default .Values.cloudProvider.dockerRegistryUrl -}}
{{- if $url -}}{{ printf "%s/" $url }}{{- end -}}
{{- end -}}

{{- define "restless.imagePullSecretName" -}}
{{- .Values.global.cloudProvider.imagePullSecretName | default .Values.cloudProvider.imagePullSecretName -}}
{{- end -}}

{{- define "restless.image" -}}
{{- printf "%s%s:%s" (include "restless.dockerRegistryUrl" .) .Values.image.repository (.Values.image.tag | default (printf "v%s" .Chart.AppVersion)) -}}
{{- end -}}

{{- define "restless.backendUrl" -}}
{{- printf "http://%s.%s.svc.cluster.local:%v" (include "restless.fullname" .) .Release.Namespace .Values.env.port -}}
{{- end -}}

{{/* scenariosDir is the chart's: the scenarios init container fills that directory. */}}
{{- define "restless.appConfig" -}}
{{- if not .Values.db.secretName -}}
{{- fail "db.secretName must name the pre-existing Secret that holds the database password" -}}
{{- end -}}
{{- if not .Values.appConfig.environments -}}
{{- fail "appConfig.environments must list at least one environment" -}}
{{- end -}}
{{- $config := deepCopy .Values.appConfig -}}
{{- $_ := set $config "scenariosDir" "/work/scenarios" -}}
{{- $results := $config.results | default dict -}}
{{- if not $results.backendUrl -}}
{{- $_ := set $results "backendUrl" (include "restless.backendUrl" .) -}}
{{- end -}}
{{- $_ := set $config "results" $results -}}
{{- toYaml $config -}}
{{- end -}}

{{- define "restless.scanNamespaces" -}}
{{- $namespaces := list -}}
{{- range .Values.appConfig.environments -}}
{{- $namespaces = concat $namespaces (.scanNamespaces | default list) -}}
{{- end -}}
{{- $namespaces | uniq | sortAlpha | toJson -}}
{{- end -}}
