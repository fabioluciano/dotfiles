[[ -t 1 ]] && command -v ncdu >/dev/null 2>&1 && alias du="ncdu --color dark -x"
if command -v eza >/dev/null 2>&1; then
    alias ls='eza --icons --git'
    alias ll='eza -l --icons --git'
    alias la='eza -la --icons --git'
    alias lt='eza --tree --icons --git'
    alias tree='eza --tree --icons --git'
    alias l='ll'
fi
command -v bat >/dev/null 2>&1 && alias cat='bat' || true
command -v duf >/dev/null 2>&1 && alias df='duf' || true
command -v procs >/dev/null 2>&1 && alias ps='procs' || true
command -v viddy &>/dev/null && alias watch='viddy'

wttr() { curl -fsS --max-time 10 "https://wttr.in/${1:-}"; }

alias g='git'
alias gs='git status'
alias gc='git commit'
alias gp='git push'
alias gl='git pull'
alias gb='git branch'
alias glog='git log --oneline --graph --decorate'

alias k='kubectl'
alias kn='kubectl ns'
alias kx='kubectl ctx'
alias kgp='kubectl get pods'
alias kgs='kubectl get svc'
alias kgd='kubectl get deployments'
alias kdp='kubectl describe pod'
alias kl='kubectl logs'
alias kaf='kubectl apply -f'
alias kdel='kubectl delete'

if command -v kubecolor >/dev/null 2>&1; then
    kcolor() { command kubecolor "$@"; }
fi

alias vim='nvim'
alias vi='nvim'
alias v='nvim'

if ! command -v pbcopy &>/dev/null; then
    if command -v xsel &>/dev/null; then
        alias pbcopy='xsel --clipboard --input'
        alias pbpaste='xsel --clipboard --output'
    elif command -v xclip &>/dev/null; then
        alias pbcopy='xclip -selection clipboard'
        alias pbpaste='xclip -selection clipboard -o'
    fi
fi

alias reload='exec zsh -l'
alias zshconfig='chezmoi edit ~/.zshrc'
alias cls='clear'

# yay: feed newlines so the "Packages to exclude" prompt never blocks.
# yay's --noconfirm does not suppress that prompt, so a run without stdin hangs.
alias yup="yes '' | yay -Syu --noconfirm"

# Chezmoi helpers
alias cm='chezmoi'
alias cma='chezmoi apply'
alias cmd='chezmoi diff'
tokens() {
    zsh-tokens-sync "$@" && tmux-tokens-sync
}

# Load vault tokens into the shell and tmux server before each tmux command.
tmux() {
    zsh-load-tokens
    tmux-tokens-sync
    command tmux "$@"
}
